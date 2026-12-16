// Whale transaction counts from Google's public Bitcoin dataset in BigQuery (LEG-122).
// On the VM the token comes from the metadata server (the VM's own service account, no key files);
// locally set BQ_TOKEN (gcloud auth print-access-token) and BQ_PROJECT.
// Every query has maximumBytesBilled, so a mistake can never scan (and bill) more than the cap.

const META = 'http://169.254.169.254/computeMetadata/v1'; // GCE metadata server (IP, so it works without DNS inside Docker)
const TX = '`bigquery-public-data.crypto_bitcoin.transactions`';

async function meta(p) {
  const r = await fetch(META + p, { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(3000) });
  if (!r.ok) throw new Error(`metadata ${p}: HTTP ${r.status}`);
  return r.text();
}

async function auth() {
  if (process.env.BQ_TOKEN) return { token: process.env.BQ_TOKEN, project: process.env.BQ_PROJECT };
  const t = JSON.parse(await meta('/instance/service-accounts/default/token'));
  return { token: t.access_token, project: await meta('/project/project-id') };
}

// Runs one standard-SQL query and returns rows as plain objects.
export async function bqQuery(sql, params, maxBytes) {
  const { token, project } = await auth();
  const H = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const base = `https://bigquery.googleapis.com/bigquery/v2/projects/${project}`;
  let r = await fetch(`${base}/queries`, {
    method: 'POST', headers: H, signal: AbortSignal.timeout(300000),
    body: JSON.stringify({ query: sql, useLegacySql: false, parameterMode: 'NAMED', queryParameters: params,
      maximumBytesBilled: String(maxBytes), timeoutMs: 120000, location: 'US' }),
  }).then(x => x.json());
  if (r.error) throw new Error(`BigQuery: ${r.error.message}`);
  const job = r.jobReference.jobId, rows = [];
  for (;;) {
    if (r.jobComplete) {
      const names = r.schema.fields.map(f => f.name);
      for (const row of r.rows || []) rows.push(Object.fromEntries(row.f.map((c, i) => [names[i], c.v])));
      if (!r.pageToken) return rows;
    }
    const q = r.pageToken ? `pageToken=${r.pageToken}&` : '';
    r = await fetch(`${base}/queries/${job}?${q}location=US&timeoutMs=120000`, { headers: H, signal: AbortSignal.timeout(300000) }).then(x => x.json());
    if (r.error) throw new Error(`BigQuery: ${r.error.message}`);
  }
}

// Per day from..to (inclusive, YYYY-MM-DD): transaction count and USD value buckets.
// prices = { 'YYYY-MM-DD': usd } (Coin Metrics PriceUSD); a transaction's value = total output (incl. change).
export async function whaleTx(from, to, prices, maxBytes) {
  const arr = Object.entries(prices).filter(([d, p]) => d >= from && d <= to && p > 0)
    .map(([d, p]) => ({ structValues: { d: { value: d }, p: { value: String(p) } } }));
  const sql = `
    WITH px AS (SELECT x.d, x.p FROM UNNEST(@prices) x),
    tx AS (
      SELECT DATE(block_timestamp) AS d, output_value / 1e8 AS btc FROM ${TX}
      WHERE NOT is_coinbase
        AND block_timestamp_month BETWEEN DATE_TRUNC(@from, MONTH) AND @to
        AND DATE(block_timestamp) BETWEEN @from AND @to)
    SELECT tx.d AS d, COUNT(*) AS n, SUM(btc * p) AS vall,
      COUNTIF(btc * p >= 1e5) AS c100k, SUM(IF(btc * p >= 1e5, btc * p, 0)) AS v100k,
      COUNTIF(btc * p >= 1e6) AS c1m,  SUM(IF(btc * p >= 1e6, btc * p, 0)) AS v1m
    FROM tx JOIN px USING (d) GROUP BY d ORDER BY d`;
  const params = [
    { name: 'from', parameterType: { type: 'DATE' }, parameterValue: { value: from } },
    { name: 'to', parameterType: { type: 'DATE' }, parameterValue: { value: to } },
    { name: 'prices', parameterType: { type: 'ARRAY', arrayType: { type: 'STRUCT',
      structTypes: [{ name: 'd', type: { type: 'DATE' } }, { name: 'p', type: { type: 'FLOAT64' } }] } },
      parameterValue: { arrayValues: arr } },
  ];
  const out = {};
  for (const r of await bqQuery(sql, params, maxBytes))
    out[r.d] = { n: +r.n, vall: Math.round(+r.vall), c100k: +r.c100k, v100k: Math.round(+r.v100k), c1m: +r.c1m, v1m: Math.round(+r.v1m) };
  return out;
}
