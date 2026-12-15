---
name: AR & AP Aging Analysis
description: Analyze accounts receivable/payable aging buckets, detect credit-balance AR / debit-balance AP reclassifications, and flag long-outstanding large balances.
---

# AR / AP Aging & Reclassification Analysis (往来款项账龄与重分类)

Audit accounts receivable (`应收账款`), accounts payable (`应付账款`), prepayments (`预付账款`), and contract liabilities / advances (`预收账款` / `合同负债`).

## 1. Identify Counterparty Balances
Inspect the ledger or sub-ledger (`往来明细账` / `往来余额表`) to locate:
- Account code (`科目编码`), counterparty name/ID (`往来单位` / `客户名称` / `供应商名称`)
- Transaction/invoice date (`业务日期` / `到期日`) and closing balance (`期末余额`)
- Balance sheet cutoff date (default: end of fiscal period from data or user prompt)

## 2. Reclassification Screening (重分类识别)
- **AR with Credit Balance (应收账款贷方余额)**: Flag counterparties where closing AR < 0 (potential reclassification to `预收账款` / `合同负债`).
- **AP with Debit Balance (应付账款借方余额)**: Flag counterparties where closing AP < 0 (potential reclassification to `预付账款`).
- **Dual-Role Counterparties (同一主体同时挂应收与应付)**: Cross-join AR and AP by counterparty name/code to identify offsetting balances.

## 3. Aging Bucket Classification (账龄划分)
Compute `age_days = DATE_DIFF('day', CAST("业务日期" AS DATE), DATE '<cutoff_date>')` and group into standard CPA aging buckets:
- `0-30 天` / `31-90 天` / `91-180 天` / `181-365 天` (1年以内)
- `1-2 年` (`366-730` days)
- `2-3 年` (`731-1095` days)
- `3 年以上` (`> 1095` days)

## 4. Risk Highlights
- Top 10 counterparties by closing balance and their share of total AR/AP (concentration risk).
- Counterparties with balances aged > 1 year or > 3 years (expected credit loss / bad debt provision focus).
- Suggest a stacked bar or aging bucket chart via `propose_chart` when helpful.
