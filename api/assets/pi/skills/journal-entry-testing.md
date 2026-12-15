---
name: Journal Entry Testing (JET)
description: Risk-based journal entry testing on general ledger vouchers — large amounts, round numbers, off-hours/weekend postings, sensitive keywords, and unusual account pairings.
---

# Journal Entry Testing (序时账风险测试)

Perform ISA 240 / CAS 1141 fraud risk testing on general ledger journal entries (`序时账` / `凭证表`).

## 1. Completeness Pre-Check
Before risk screening, verify voucher completeness:
- Total row count, distinct voucher count, date range (`MIN`/`MAX` posting date).
- Voucher-level debit vs. credit balance (`SUM("借方金额") - SUM("贷方金额") = 0` per voucher).
- Check for gaps in voucher numbering sequences within each period.

## 2. Standard JET Risk Scenarios
Run targeted queries via `run_query` for each risk dimension (adapt column names from `describe_tables`):

1. **Large / Material Entries (大额异常凭证)**
   - Entries exceeding user-specified materiality threshold (or top 20 by `GREATEST(ABS("借方金额"), ABS("贷方金额"))`).
2. **Round-Number Amounts (整百/整千/整万金额)**
   - Entries where amount >= 10,000 and `MOD(ABS("借方金额"), 10000) = 0` (or `1000`).
3. **Off-Hours / Weekend / Year-End Postings (非工作日/期末异常过账)**
   - `EXTRACT(ISODOW FROM CAST("制单日期" AS DATE)) IN (6, 7)` (Saturday/Sunday).
   - Postings on the last 3 days of the fiscal period or after period close.
4. **Sensitive Narration Keywords (摘要敏感词)**
   - Filter `"摘要"` for keywords such as `'调账'`, `'冲销'`, `'暂估'`, `'手工'`, `'红冲'`, `'借款'`, `'关联'`, `'补贴'`, `'返利'`, `'更正'`, `'adjust'`, `'manual'`, `'reversal'`.
5. **Unusual Debit-Credit Pairings (异常借贷组合)**
   - Identify rare `(debit_subject_prefix, credit_subject_prefix)` combinations (e.g., revenue credited against non-cash/non-AR accounts, or direct equity adjustments).
6. **Preparer / Approver Segregation (制单与审核同人)**
   - If `"制单人"` and `"审核人"` columns exist, flag entries where `"制单人" = "审核人"` or approver is blank.

## 3. Workpaper Summary
Present a risk matrix table showing: Scenario, Hit Count, Total Amount, and Top Sample Vouchers (date, voucher no., subject, narration, amount).
