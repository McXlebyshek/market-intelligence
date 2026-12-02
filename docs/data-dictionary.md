# Data dictionary (feature version `fv1`)

Все окна — **завершенные сессии** (EOD). Цены для технических признаков — split-adjusted к шкале `as_of`
(совпадает с текущей raw-шкалой); доходности по total-return индексу, если известны дивиденды, иначе price return
(колонка `return_basis`). В JSON доли — decimal ratio (0.12 = 12%). `null` = неизвестно; причины в `null_reasons`
(`MISSING`, `STALE`, `NOT_APPLICABLE`, `NOT_ENTITLED`, `INVALID`, `INSUFFICIENT_HISTORY`). Нули не подставляются.

## Цена и объем (`src/analytics/indicators.ts`)

| Поле | Формула | Мин. наблюдений |
|---|---|---|
| `ret_n` (5/21/63/126/252) | `P[t]/P[t-n]-1` | n+1 |
| `ret_12_1` | `P[t-21]/P[t-252]-1` | 253 |
| `rs_n` | `(1+R_stock)/(1+R_bench)-1` на одинаковых датах; бенчмарк `benchmarks.market` | n+1 |
| `rs_accel_21` | `rs_21[t] − rs_21[t-21]` (непересекающиеся окна) | 43 |
| `rs_percentile` | средний перцентиль rs_63/126/252 в MAIN+EMERGING, ties = average rank | — |
| `sma20/50/150/200` | среднее последних n закрытий | n |
| `sma200_slope_20` | `SMA200[t]/SMA200[t-20]-1` | 220 |
| `dist_52w_high` | `C/max(H, 252 incl. today)-1` | 252 |
| `dist_prior_252_high` / `new_52w_high` | против максимума 252 предыдущих сессий **без** сегодняшней | 253 |
| `rvol20` | `V[t]/mean(V[t-20..t-1])` | 21 |
| `vol_robust_z60` | `(ln V − median)/(1.4826·MAD)` по 60 предыдущим; MAD=0 → null | 61 (≥80% >0) |
| `median_dollar_vol_20` | `median(C·V, 20)` (split-consistent) | 20 |
| `atr14` | TR = `max(H−L, |H−Cprev|, |L−Cprev|)`; Wilder, старт = SMA14 TR | 15 |
| `atr_pct` | `ATR14/C` | 15 |
| `realized_vol_20/63` | sample stdev лог-доходностей × √252 | n+1 |
| `drawdown_from_peak` / `max_drawdown_252` | `X/running_max(X)-1` по TR-ряду | 2 / 252 |
| `gap_last` | `O[t]/C[t-1]-1` | 2 |
| `compression_atr_20_60` | среднее ATR% за 20 / за 60 сессий | 75 |
| `range_pct_20` | `(maxH20 − minL20)/mid` | 20 |
| `extension_sma50_atr` | `(C − SMA50)/ATR14` | 50 |
| `spread_bps` | `(ask−bid)/mid·10000` | — |

## Фундаментал (`src/analytics/fundamentals.ts`, `src/normalization/financials.ts`)

| Поле | Определение |
|---|---|
| дискретные кварталы | 3М-факты; иначе Q2=6M−Q1, Q3=9M−6M (или −Q1−Q2), Q4=FY−9M (или −Q1−Q2−Q3), только из версий, поданных не позже производящей отчетности |
| `available_at` | следующая сессия после даты подачи (`filed`) — консервативно |
| `revenue_yoy`, `eps_yoy` | квартал / тот же квартал год назад −1, только при знаменателе > 0 |
| `eps_abs_change`, `eps_transition` | абсолютное изменение и флаг `TO_PROFIT/TO_LOSS/STILL_LOSS/PROFIT` |
| `revenue_accel` | `revenue_yoy[t] − revenue_yoy[t-1q]` |
| TTM | сумма 4 смежных (75–105 дн.) кварталов, иначе null |
| маржи | gross/operating/net/FCF TTM ÷ revenue TTM |
| `fcf_ttm` | `CFO − |capex|`; для SIC 6000–6799 → `NOT_APPLICABLE` |
| `net_debt` | `LongTermDebt − Cash` (прокси; краткосрочный долг не всегда доступен) |
| `dilution_yoy` | shares outstanding (dei cover page) vs значение ~1 год назад |
| `market_cap` | raw close × shares outstanding, известные на дату; мультиклассовые эмитенты — флаг и учет один раз на эмитента |
| `pe_ttm` | cap / net income TTM при NI > 0 |
| `ps_ttm`, `ev_sales` (PROXY), `fcf_yield` | cap/rev; (cap+debt−cash)/rev; FCF/cap |
| percentiles оценки | месячные точки PIT (цена тогда × акции, известные тогда / TTM, известный тогда), ≥12 точек |

## Скоринг (`src/screening/screen.ts`)

Субскоры = среднее перцентилей компонентов (базис MAIN+EMERGING; высокое — лучше, низкое — инвертировано):
momentum (ret_63, ret_126, ret_12_1), fundamental (revenue_yoy, revenue_accel, Δop margin, eps_abs_change),
rs_trend (rs_126, rs_252, dist_52w_high, sma200_slope), volume (rvol20, robust z), valuation (P/S↓, FCF yield↑),
liquidity_risk (dollar volume↑, vol_63↓). `composite = weighted_mean(available) × coverage`, null при coverage < 0.7.
Ранговое преобразование ограничивает выбросы. Composite — навигация, не вероятность и не сигнал.

## Стратегии (`src/strategies`)

Единый контракт `SetupResult`: `strategy_id/version, status, as_of, support/resistance, trigger, trigger_rule,
initial_stop_candidates[], invalidation, evidence, risk_flags, missing, reason_codes, available_at,
conditions_met/total`. Параметры — `config/default.json → strategies`.
