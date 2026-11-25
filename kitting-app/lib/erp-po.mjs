// PO / Code KHSX từ Next ERP → bảng po của MM để Planner gom Kit (2026-11-25). Đặc tả: docs/ERP_DONG_BO_PHIEU.md mục 5.
//
// KHSX trên ERP quyết định PO nào sản xuất (Chuyển KHSX PO SS, Tạo Unplan → Code UPL / RMA, PO tự lập ADD). MM kéo danh sách
// đó (`list_pos`, cron 15 phút cùng kế hoạch Line, bật bằng `req_sync`) → đánh dấu `po.erp_pos = 1`:
//   - PO SS (SAP): ghép PO SAP MM đã nhập theo số PO; chưa có thì tạo PO SAP (created_by 'ERP').
//   - UPL / RMA / ADD: PO nội bộ đúng số ERP (po_type UNPLAN / RMA / ADD, created_by 'ERP', Line ấn định = Line của Code).
//   - PO đã nằm trong phiếu ERP KHSX tự gom (luồng phiếu Kế hoạch cũ, `erp_request` mà không có `mm_kit`) → bỏ qua (đi theo
//     erp-request.mjs như cũ).
// Kit MM chứa PO `erp_pos` đã soạn → erp-request.mjs báo ERP `report_kit` / `report_receipt`.
import { tx, normalizePo } from './db.mjs';
import { cfgSet } from './erp-line.mjs';
import { ensureErpReqSchema, ERP_REQ_METHOD, erpMessage } from './erp-request.mjs';
import { ensurePoSchema } from './po-sync.mjs';

const TYPES = new Set(['SAP', 'UNPLAN', 'RMA', 'ADD']);
const lineOf = (db, text) => {
  const key = String(text || '').replace(/\s+/g, '').toLowerCase();
  return key ? db.prepare("SELECT name FROM lines WHERE active = 1 AND lower(replace(name, ' ', '')) = ?").get(key)?.name || '' : '';
};
// Kit của PO đã bắt đầu kitting / giao (không sửa SL / hủy PO nữa).
const started = (db, key) => !!db.prepare(`SELECT 1 FROM kit_order_po x JOIN kit_order k ON k.id = x.kit_id WHERE x.po_key = ?
  AND (k.vln_status <> 'pending' OR k.hv_status <> 'pending' OR EXISTS (SELECT 1 FROM kit_item i WHERE i.kit_id = k.id AND i.kitted > 0))`).get(key);
const hist = (db, key, kind, changes) => db.prepare('INSERT INTO po_history(po_key, import_id, kind, changes) VALUES (?,?,?,?)').run(key, null, kind, JSON.stringify(changes));

// PO MM đang giữ từ ERP (gửi `known` để ERP báo PO nào đã ra khỏi danh sách).
export const knownErpPos = db => { ensureErpReqSchema(db); return db.prepare('SELECT po_no FROM po WHERE COALESCE(erp_pos, 0) = 1').all().map(r => r.po_no); };

// Gọi ERP `list_pos` (ngoài transaction khi chạy cron). Trả { data } | { error }.
export function pullErpPos(makePost, cfg, known) {
  const r = makePost(cfg)(`/api/method/${ERP_REQ_METHOD}.list_pos`, { known });
  if (r.status === 401) return { error: 'Next ERP từ chối khóa API (401) — kiểm tra API key / secret của tài khoản bot.' };
  if (r.status === 403) return { error: 'Tài khoản bot chưa có role "MM Sync" trên Next ERP (403) — nhờ IT gán role.' };
  if (r.status < 200 || r.status >= 300) return { error: r.status ? erpMessage(r.json, r.status) : 'Không kết nối được Next ERP (mạng).' };
  return { data: r.json?.message || {} };
}

export function applyErpPos(db, data, { username = 'ERP', source = 'ERP' } = {}) {
  ensurePoSchema(db);
  ensureErpReqSchema(db);
  return tx(db, () => {
    const s = { ok: true, source, rows: 0, added: 0, updated: 0, cancelled: 0, skipped: 0, warn: [] };
    for (const r of data?.pos || []) {
      const key = normalizePo(r.po), type = TYPES.has(r.poType) ? r.poType : 'SAP';
      if (!key || !r.modelCode) continue;
      s.rows++;
      // PO trong phiếu ERP KHSX tự gom (luồng cũ): theo erp-request.mjs, không cho Planner MM gom lại.
      if (r.erp_request && !r.mm_kit) { s.skipped++; continue; }
      const p = db.prepare('SELECT * FROM po WHERE po_key = ?').get(key);
      const qty = Number(r.planQty) || 0, made = Number(r.productionQty) || 0;
      const cancel = /^cancel/i.test(String(r.planStatus || ''));
      if (!p) {
        if (cancel) continue;
        const fixed = type === 'SAP' ? null : (lineOf(db, r.fixedLine) || null);
        db.prepare(`INSERT INTO po(po_key, po_no, plan_date, master_line, basic_model, model_code, plan_qty, production_qty, remain_qty, plan_status,
            plan_start, plan_end, po_type, fixed_line, ref_doc, note, created_by, in_source, erp_pos)
          VALUES (?,?,?,'',?,?,?,?,?,'',?,?,?,?,?,?,'ERP',1,1)`)
          .run(key, r.po, r.planDate || null, r.basicModel || '', r.modelCode, qty, made, Math.max(0, qty - made), r.planStart || '', r.planEnd || '',
            type, fixed, String(r.unplan_request || '').slice(0, 60) || null, String(r.note || '').slice(0, 200) || null);
        hist(db, key, 'new', { po_type: [null, type], plan_qty: [null, qty], created_by: [null, 'ERP'] });
        s.added++;
        continue;
      }
      if (!p.erp_pos) db.prepare('UPDATE po SET erp_pos = 1 WHERE po_key = ?').run(key);
      // Chỉ PO nội bộ do ERP tạo mới cập nhật theo ERP (PO SAP giữ nguồn SAP / MES như cũ).
      if (p.created_by !== 'ERP' || p.po_type === 'SAP') continue;
      if (cancel) {
        if (started(db, key)) s.warn.push(`${r.po}: ERP đã hủy nhưng Kit đã kitting — Kho thu hồi / trả kho.`);
        else if (!/^cancel/i.test(p.plan_status || '')) { db.prepare("UPDATE po SET plan_status = 'Cancel', synced_at = datetime('now') WHERE po_key = ?").run(key); hist(db, key, 'cancel', { plan_status: [p.plan_status || '', 'Cancel'] }); s.cancelled++; }
        continue;
      }
      const ch = {};
      if (made !== p.production_qty) ch.production_qty = [p.production_qty, made];
      if (!started(db, key)) {
        if (qty !== p.plan_qty) ch.plan_qty = [p.plan_qty, qty];
        if (r.modelCode !== p.model_code) ch.model_code = [p.model_code, r.modelCode];
        const fixed = lineOf(db, r.fixedLine) || null;
        if (fixed && fixed !== p.fixed_line) ch.fixed_line = [p.fixed_line, fixed];
      }
      if (!Object.keys(ch).length) continue;
      const plan = ch.plan_qty ? qty : p.plan_qty;
      db.prepare(`UPDATE po SET plan_qty = ?, production_qty = ?, remain_qty = ?, model_code = ?, fixed_line = ?, synced_at = datetime('now') WHERE po_key = ?`)
        .run(plan, made, Math.max(0, plan - made), ch.model_code ? r.modelCode : p.model_code, ch.fixed_line ? ch.fixed_line[1] : p.fixed_line, key);
      hist(db, key, ch.production_qty && Object.keys(ch).length === 1 ? 'prod' : 'change', ch);
      s.updated++;
    }
    // PO MM đang giữ mà ERP không còn trả: hủy / xoá / KHSX hủy chuyển → PO nội bộ ERP hủy (chưa kitting), PO SAP chỉ bỏ cờ ERP.
    for (const g of data?.gone || []) {
      if (!['cancelled', 'deleted', 'not_transferred'].includes(g.state)) continue;
      const key = normalizePo(g.po), p = db.prepare('SELECT * FROM po WHERE po_key = ?').get(key);
      if (!p) continue;
      if (p.created_by === 'ERP' && p.po_type !== 'SAP') {
        if (started(db, key)) { s.warn.push(`${p.po_no}: ERP đã gỡ nhưng Kit đã kitting — Kho thu hồi / trả kho.`); continue; }
        if (!/^cancel/i.test(p.plan_status || '')) { db.prepare("UPDATE po SET plan_status = 'Cancel', synced_at = datetime('now') WHERE po_key = ?").run(key); hist(db, key, 'cancel', { plan_status: [p.plan_status || '', 'Cancel'], _by: 'ERP' }); s.cancelled++; }
      }
      db.prepare('UPDATE po SET erp_pos = 0 WHERE po_key = ?').run(key);
    }
    s.changed = !!(s.added || s.updated || s.cancelled);
    db.prepare('INSERT INTO import_log(kind, source, summary, created_by) VALUES (?,?,?,?)').run('ERP_PO', source, JSON.stringify(s), username);
    db.prepare("DELETE FROM import_log WHERE kind = 'ERP_PO' AND created_at < datetime('now', '-30 days')").run();
    cfgSet(db, 'po_ok_at', new Date().toISOString());
    return s;
  });
}
