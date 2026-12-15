---
name: Trial Balance Reconciliation
description: Reconcile trial balance opening/period/closing equations, total debit vs credit equilibrium, and parent-to-child account hierarchy rollups.
---

# Trial Balance Reconciliation (科目余额表试算平衡勾稽)

Use this workflow to audit a trial balance (`科目余额表`) for mathematical integrity and structural consistency before substantive testing.

## 1. Schema Discovery
1. Call `search_tables` and `describe_tables` to identify the trial balance table and exact column names for:
   - Account code (`科目编码`) & account name (`科目名称`) & level (`级次` / `是否末级`)
   - Opening debit/credit (`期初借方`, `期初贷方` or `期初余额` + `方向`)
   - Period debit/credit (`本期借方`, `本期贷方`)
   - Closing debit/credit (`期末借方`, `期末贷方` or `期末余额` + `方向`)

## 2. Core Reconciliation Checks
Execute these checks via `run_query`:

### Check A — Horizontal Row Equation (期初 + 本期发生 = 期末)
For each account row, verify:
```sql
SELECT
    "科目编码",
    "科目名称",
    (COALESCE("期初借方", 0) - COALESCE("期初贷方", 0))
      + (COALESCE("本期借方", 0) - COALESCE("本期贷方", 0))
      - (COALESCE("期末借方", 0) - COALESCE("期末贷方", 0)) AS "勾稽差异"
FROM "trial_balance"
WHERE ABS(
    (COALESCE("期初借方", 0) - COALESCE("期初贷方", 0))
    + (COALESCE("本期借方", 0) - COALESCE("本期贷方", 0))
    - (COALESCE("期末借方", 0) - COALESCE("期末贷方", 0))
) > 0.005
ORDER BY ABS("勾稽差异") DESC;
```

### Check B — Vertical Trial Balance Equilibrium (借贷平衡)
Verify at Level 1 (一级科目) and at leaf level (末级科目):
- `SUM(期初借方) = SUM(期初贷方)`
- `SUM(本期借方) = SUM(本期贷方)`
- `SUM(期末借方) = SUM(期末贷方)`

### Check C — Parent-Child Hierarchy Rollup (上下级汇总核对)
Aggregate leaf accounts by their 4-digit Level 1 prefix (`LEFT("科目编码", 4)`) and join against Level 1 rows to detect orphaned sub-accounts or rollup mismatches.

## 3. Reporting Output
Summarize:
1. Pass/fail status of Horizontal, Vertical, and Hierarchy checks.
2. Total number of out-of-balance accounts and maximum absolute variance.
3. Top discrepant accounts with exact amounts for auditor follow-up.
