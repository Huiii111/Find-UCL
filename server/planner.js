// "Plan my study time": pick the best one-hour study blocks around a student's
// lectures. Solved by Timefold's Employee Shift Scheduling model when
// TIMEFOLD_API_KEY is set (https://app.timefold.ai), otherwise locally.
//
// The student is the one "employee"; every candidate block (floor × hour) is a
// "shift" tagged with its building, floor, kind of space and sockets, and with a
// priority (1 best … 10 worst) from the forecast crowd and noise.
//   Hard: no blocks during lectures (unavailable time spans), no more than the
//         hours asked for (contract), only floors with sockets if charging is
//         needed (required shift tag), never two places at once (built in).
//   Soft: fill the best-priority blocks; prefer favourite buildings (preferred shift tags).
//
// Input:  { hours, timeZone, busy: [{ start, end }], needPower, favourites: [buildingId],
//           options: [{ buildingId, floor, kind, power, start, end, priority }] }  (ISO times)
// Output: { blocks: [{ buildingId, floor, start, end }], source: 'timefold' | 'local', note? }

const BASE = 'https://app.timefold.ai/api/models/employee-scheduling/v1';
const DEADLINE_MS = 30_000; // Timefold queues the run first; give it this long in total

const overlaps = (a, b) => Date.parse(a.start) < Date.parse(b.end) && Date.parse(b.start) < Date.parse(a.end);
const buildingTag = (id) => `building:${id}`;
export const tagsOf = (o) => [buildingTag(o.buildingId), `floor:${o.buildingId}/${o.floor}`, `kind:${o.kind}`, ...(o.power ? ['power'] : [])];
// Every tag an employee rule mentions must be declared with a tag type, or Timefold rejects the dataset.
const TAG_TYPE = { building: 'Building', floor: 'Floor', kind: 'Kind', power: 'Power' };
const tagType = (tag) => TAG_TYPE[tag.split(':')[0]];
const block = ({ buildingId, floor, start, end }) => ({ buildingId, floor, start, end });

// Blocks are whole hours, so the best plan is simply the best floor in each free
// hour, keeping the `hours` best hours. Favourites win ties; then the earlier hour.
export function planLocally({ hours, busy, needPower, favourites, options }) {
  const rank = (o) => o.priority - (favourites.includes(o.buildingId) ? 0.5 : 0);
  const bestPerSlot = new Map();
  for (const o of options) {
    if ((needPower && !o.power) || busy.some((b) => overlaps(o, b))) continue;
    const cur = bestPerSlot.get(o.start);
    if (!cur || rank(o) < rank(cur)) bestPerSlot.set(o.start, o);
  }
  return [...bestPerSlot.values()]
    .sort((a, b) => rank(a) - rank(b) || Date.parse(a.start) - Date.parse(b.start))
    .slice(0, hours)
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
    .map(block);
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

// The request we send Timefold (exported so it can be inspected in tests).
export function timefoldRequest({ hours, timeZone, busy, needPower, favourites, options }) {
  const tags = new Set(['power', ...favourites.map(buildingTag), ...options.flatMap(tagsOf)]);
  return {
    config: { run: { name: 'finducl-study-plan', termination: { spentLimit: 'PT5S', unimprovedSpentLimit: 'PT2S' } } },
    modelInput: {
      tagTypes: Object.values(TAG_TYPE).map((id) => ({ id })),
      tags: [...tags].map((id) => ({ id, tagType: tagType(id) })),
      globalRules: {
        shiftTagMatchRules: [
          { id: 'needsCharging', satisfiability: 'REQUIRED' }, // employee requiredShiftTags → hard
          { id: 'favouriteBuildings', satisfiability: 'PREFERRED', tagTypeMatchMultipliers: { Building: 1 } }, // preferredShiftTags → soft
        ],
      },
      contracts: [{
        id: 'study',
        periodRules: [{ id: 'studyHours', period: 'DAY', satisfiability: 'REQUIRED', minutesWorkedLimit: { minutesWorkedMax: hours * 60 } }],
      }],
      employees: [{
        id: 'student',
        contracts: ['study'],
        timeZoneId: timeZone,
        unavailableTimeSpans: busy,
        ...(needPower ? { requiredShiftTags: ['power'] } : {}),
        ...(favourites.length ? { preferredShiftTags: favourites.map(buildingTag) } : {}),
      }],
      // Readable ids ("student-centre/2/2026-10-30T13:00:00.000Z") so the run makes sense in the Timefold app.
      shifts: options.map((o) => ({ id: `${o.buildingId}/${o.floor}/${o.start}`, start: o.start, end: o.end, tags: tagsOf(o), priority: String(o.priority) })),
    },
  };
}

async function planWithTimefold(input) {
  const deadline = Date.now() + DEADLINE_MS;
  // The trial tenant runs one plan at a time: if another is still running, wait for it.
  let created;
  while (!created) {
    try {
      created = await tf('/schedules', { method: 'POST', body: JSON.stringify(timefoldRequest(input)) });
    } catch (err) {
      if (!/concurrent/i.test(err.message) || Date.now() > deadline - 10_000) throw err;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  const byId = new Map(input.options.map((o) => [`${o.buildingId}/${o.floor}/${o.start}`, o]));
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    const run = await tf(`/schedules/${created.id}`);
    const status = run.metadata?.solverStatus;
    if (status === 'SOLVING_FAILED') throw new Error('Timefold could not solve the plan');
    if (status === 'DATASET_INVALID') {
      const v = await tf(`/schedules/${created.id}/validation-result`).catch(() => ({}));
      const why = (v.issues ?? []).filter((i) => i.severity === 'ERROR').map((i) => i.legacyMessage ?? i.code);
      throw new Error(`Timefold rejected the data: ${why.join('; ') || 'invalid dataset'}`);
    }
    if (status !== 'SOLVING_COMPLETED') continue;
    if (!run.metadata.score?.startsWith('0hard')) throw new Error(`Timefold broke a hard rule (${run.metadata.score})`);
    return run.modelOutput.shifts
      .filter((s) => s.employee && byId.has(s.id))
      .map((s) => byId.get(s.id))
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
      .map(block);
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
