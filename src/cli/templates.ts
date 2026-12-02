import fs from 'node:fs';
import path from 'node:path';

/** JSON templates with FICTIONAL values (BOXR etc. exist only in the synthetic offline dataset). */
export const TEMPLATES: Record<string, unknown> = {
  'plan.json': { ticker: 'BOXR', entry: 214.0, stop: 179.9, sector: 'Technology', note: 'fictional example' },
  'fill.json': {
    external_id: 'paper-boxr-buy-0001',
    owner_confirmed: true,
    mode: 'paper',
    position_id: 'demo-001',
    ticker: 'BOXR',
    side: 'BUY',
    quantity: '15',
    price: '168.10',
    fees: '1.00',
    executed_at: '2026-07-01T14:35:00Z',
    note: 'paper fill at the price I would have received; fictional example',
    passport: {
      thesis: 'Fictional: accelerating revenue and a confirmed Darvas breakout on volume.',
      strategy: 'darvas',
      horizon: '3-12 months',
      sources: ['run 20261130T...-research (fictional)'],
      catalysts: [{ event: 'next quarterly report', date_or_condition: 'ESTIMATED 2027-02', evidence: 'events.csv' }],
      scenarios: { bull: 'growth continues, new boxes form', base: 'range-bound', bear: 'failed breakout, back into the box' },
      counterarguments: ['valuation already high vs peers', 'single-quarter acceleration'],
      invalidation: ['close back inside the box below its bottom', 'revenue growth turns negative'],
      initial_stop_candidate: '154.50',
      max_risk_usd: '250',
      review_due: '2026-07-31',
      source_run_id: 'example-run',
      original_metrics: { close_raw: 168.53, rs_126: 0.12, revenue_yoy: 0.21 },
    },
  },
  'stop-confirmation.json': {
    external_id: 'paper-boxr-stop-0001',
    owner_confirmed: true,
    position_id: 'demo-001',
    stop_price: '154.50',
    status: 'CONFIRMED',
    evidence: 'paper: stop noted in my journal (real: checked the open order in the broker UI)',
    effective_at: '2026-07-01T15:00:00Z',
  },
  'close-fill.json': {
    external_id: 'paper-boxr-sell-0001',
    owner_confirmed: true,
    position_id: 'demo-001',
    quantity: '15',
    price: '213.20',
    fees: '1.00',
    executed_at: '2026-11-30T20:00:00Z',
    reason: 'fictional example',
  },
  'reversal.json': {
    external_id: 'paper-boxr-fix-0001',
    owner_confirmed: true,
    position_id: 'demo-001',
    reverses: 'paper-boxr-buy-0001',
    reason: 'entered wrong price; record a corrected fill afterwards',
    effective_at: '2026-07-01T16:00:00Z',
  },
  'review.json': {
    review_id: 'ai-review-0001',
    position_id: 'demo-001',
    source: 'AI',
    reviewed_by_owner: true,
    created_at: '2026-11-30T23:00:00Z',
    action: 'HOLD',
    summary: 'Fictional AI opinion: thesis intact; watch next report. I checked sources myself.',
    owner_decision: 'raise stop only after broker check; review next week',
    tickers: ['BOXR'],
  },
  'themes.json': [
    {
      theme_id: 'grid_equipment',
      name: 'Grid equipment for data-center power demand (fictional example)',
      definition: 'Demand for transformers/cooling driven by data-center capex.',
      value_chain: ['data centers', 'utilities', 'transformers', 'cooling'],
      demand_drivers: ['capex announcements (verify sources)'],
      risks: ['capex cycle reversal', 'supply normalisation'],
      evidence: [{ url: 'https://example.com/fictional-source', date: '2026-11-01' }],
      status: 'expanding',
      valid_from: '2026-11-01',
      links: [
        { ticker: 'GRDX', exposure_order: 2, exposure_type: 'segment revenue (fictional)', evidence: 'fictional example evidence', evidence_date: '2026-11-01', confidence: 'LOW' },
        { ticker: 'COOL', exposure_order: 3, exposure_type: 'products (fictional)', evidence: 'fictional example evidence', evidence_date: '2026-11-01', confidence: 'LOW' },
      ],
    },
  ],
  'config.json': {
    _comment: 'Copy to user/config.json and edit. Local only (gitignored). Values here are examples, not recommendations.',
    risk: { account_equity: null, available_cash: null, risk_per_trade_pct: 0.005, portfolio_open_risk_cap_pct: 0.02 },
  },
};

export function writeTemplates(userDir: string, overwrite = false): string[] {
  const dir = path.join(userDir, 'templates');
  fs.mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  for (const [name, body] of Object.entries(TEMPLATES)) {
    const p = path.join(dir, name);
    if (fs.existsSync(p) && !overwrite) continue;
    fs.writeFileSync(p, JSON.stringify(body, null, 2) + '\n');
    written.push(`templates/${name}`);
  }
  return written;
}
