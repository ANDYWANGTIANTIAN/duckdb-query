---
name: Financial SQL Rules (CPA)
description: DuckDB SQL standards for CPA financial data — preserve VARCHAR subject/voucher codes, exact DECIMAL arithmetic, debit/credit conventions, and red-ink reversals.
---

# Financial SQL Rules (CPA Workbench)

Apply these rules whenever writing or reviewing DuckDB SQL against accounting ledgers, trial balances, vouchers, invoices, or bank statements.

## 1. Identifier & String Precision Rules
- Always quote Chinese or special-character column and table names with double quotes (`"科目编码"`, `"借方金额"`). Never use backticks.
- Treat account/subject codes (`"科目编码"`), voucher numbers (`"凭证号"`), invoice numbers (`"发票号"`), tax IDs (`"税号"`), and bank accounts (`"银行账号"`) as `VARCHAR`.
- Never cast code columns to `INTEGER` or `BIGINT` (this strips leading zeros such as `'001001'` or overflows >18-digit account numbers).
- Use `LIKE '1001%'` or `starts_with("科目编码", '1001')` for hierarchy prefix matching.

## 2. Exact Monetary Arithmetic
- Never cast monetary columns to `DOUBLE` or `FLOAT`. Always use `DECIMAL(18, 2)` or `DECIMAL(38, 2)`.
- Wrap nullable monetary columns with `COALESCE("借方金额", 0::DECIMAL(18, 2))` before summing or subtracting.
- Compare balances with an explicit tolerance only when checking rounding differences (e.g., `ABS(diff) > 0.005`), and always report exact unrounded variance.

## 3. Debit / Credit Direction & Red-Ink (红冲) Handling
- Do not assume all negative numbers are errors: Chinese accounting systems commonly record reversal/red-ink entries as negative amounts on the original side.
- Always inspect whether the ledger stores:
  - Separate `"借方金额"` and `"贷方金额"` columns, or
  - A single `"金额"` column paired with a `"方向"` (`'借'` / `'贷'` or `'D'` / `'C'`) column.
- When netting balances, explicitly state the normal balance direction:
  - Asset / Cost / Expense accounts: `Closing = Opening + Debit - Credit`
  - Liability / Equity / Revenue accounts: `Closing = Opening + Credit - Debit`

## 4. Audit Evidence & Grounding
- Every conclusion must be backed by an executed `run_query` result.
- Include voucher date, voucher number, subject code, counterparty, and exact amounts in drill-down evidence queries so auditors can trace directly to source workpapers.
