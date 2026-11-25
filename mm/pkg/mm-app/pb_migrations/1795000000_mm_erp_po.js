/// <reference path="../pb_data/types.d.ts" />
// PO / Code KHSX từ Next ERP cho Planner MM gom Kit + báo ERP report_kit / report_receipt (erp-po.mjs, erp-request.mjs,
// 2026-11-25). Chạy lại nhiều lần an toàn.
migrate((app) => {
  const q = sql => app.db().newQuery(sql).execute();
  for (const [t, c, type] of [['po', 'erp_pos', 'INTEGER'], ['erp_report', 'method', 'TEXT'], ['erp_report', 'payload', 'TEXT']]) {
    try { q(`ALTER TABLE ${t} ADD COLUMN ${c} ${type}`); } catch (_) { }   // cột đã có thì bỏ qua
  }
}, (app) => { });
