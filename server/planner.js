// "Plan my study time": pick the best one-hour study blocks around a student's
// lectures. Solved by Timefold's Employee Shift Scheduling model when
// TIMEFOLD_API_KEY is set (https://app.timefold.ai), otherwise locally.
//
// The student is the one "employee"; every candidate block (floor × hour) is a
// "shift" whose priority (1 best … 10 worst) comes from the forecast crowd and
// noise. A contract caps the study time, lectures are unavailable time spans,
// and Timefold assigns the best non-overlapping blocks.
//
// Input:  { hours, timeZone, busy: [{ start, end }],
//           options: [{ buildingId, floor, start, end, priority }] }  (ISO times)
// Output: { blocks: [{ buildingId, floor, start, end }], source: 'timefold' | 'local', note? }

const BASE = 'https://app.timefold.ai/api/models/employee-scheduling/v1';
const DEADLINE_MS = 30_000; // Timefold queues the run first; give it this long in total

const overlaps = (a, b) => Date.parse(a.start) < Date.parse(b.end) && Date.parse(b.start) < Date.parse(a.end);

// Blocks are whole hours, so the best plan is simply the best floor in each free
// hour, keeping the `hours` best hours. Ties go to the earlier hour.
export function planLocally({ hours, busy, options }) {
  const bestPerSlot = new Map();
  for (const o of options) {
    if (busy.some((b) => overlaps(o, b))) continue;
    const cur = bestPerSlot.get(o.start);
    if (!cur || o.priority < cur.priority) bestPerSlot.set(o.start, o);
  }
  return [...bestPerSlot.values()]
    .sort((a, b) => a.priority - b.priority || Date.parse(a.start) - Date.parse(b.start))
    .slice(0, hours)
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
    .map(({ buildingId, floor, start, end }) => ({ buildingId, floor, start, end }));
}

async function tf(path, init = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { 'X-API-KEY': process.env.TIMEFOLD_API_KEY, 'Content-Type': 'application/json', accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message || `Timefold HTTP ${res.status}`);
  return body;
}

async function planWithTimefold({ hours, timeZone, busy, options }) {
  const shifts = options.map((o, i) => ({ id: `s${i}`, start: o.start, end: o.end, priority: String(o.priority) }));
  const created = await tf('/schedules', {
    method: 'POST',
    body: JSON.stringify({
      config: { run: { name: 'finducl-study-plan', termination: { spentLimit: 'PT5S', unimprovedSpentLimit: 'PT2S' } } },
      modelInput: {
        contracts: [{
          id: 'study',
          periodRules: [{ id: 'studyHours', period: 'DAY', satisfiability: 'REQUIRED', minutesWorkedLimit: { minutesWorkedMax: hours * 60 } }],
        }],
        employees: [{ id: 'student', contracts: ['study'], timeZoneId: timeZone, unavailableTimeSpans: busy }],
        shifts,
      },
    }),
  });
  const deadline = Date.now() + DEADLINE_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    const run = await tf(`/schedules/${created.id}`);
    const status = run.metadata?.solverStatus;
    if (status === 'SOLVING_FAILED') throw new Error('Timefold could not solve the plan');
    if (status !== 'SOLVING_COMPLETED') continue;
    if (!run.metadata.score?.startsWith('0hard')) throw new Error(`Timefold broke a hard rule (${run.metadata.score})`);
    return run.modelOutput.shifts
      .filter((s) => s.employee)
      .map((s) => options[Number(s.id.slice(1))])
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
      .map(({ buildingId, floor, start, end }) => ({ buildingId, floor, start, end }));
  }
  throw new Error('Timefold took too long');
}

export async function planStudy(input) {
  if (!process.env.TIMEFOLD_API_KEY) return { blocks: planLocally(input), source: 'local', note: 'No TIMEFOLD_API_KEY on the server.' };
  try {
    return { blocks: await planWithTimefold(input), source: 'timefold' };
  } catch (err) {
    console.warn('Timefold plan failed, planning locally:', err.message);
    return { blocks: planLocally(input), source: 'local', note: `Timefold unavailable (${err.message}).` };
  }
}
