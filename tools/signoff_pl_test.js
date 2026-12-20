/* Tests for tools/signoff_pl.js, against PL's fake GitHub (tests/fake-hub.js) holding made-up PL
   projects and EE, ME, and FW reviews:

     node tools/signoff_pl_test.js

   Prints each failure and a PASS or FAIL line, and exits non-zero on failure. Nothing here is real. */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');
const cli = require('./signoff_pl.js');

const eng = cli.loadEngine(process.env.SIGNOFF_PL_ASSETS);
const { M, C, P } = eng;
vm.runInThisContext(fs.readFileSync(path.join(cli.PL_ROOT, 'tests', 'fake-hub.js'), 'utf8'), { filename: 'fake-hub.js' });
const FakeHub = globalThis.FakeHub;

// ── Fixtures ───────────────────────────────────────────────
const OWNER = C.repos.owner, LOGIN = 'aric';
const PLDATA = OWNER + '/' + C.repos.dataRepo, PLSHARED = OWNER + '/' + C.repos.prefix + 'shared-test';
const tool = (id) => C.tools.find((t) => t.id === id);
const EE = OWNER + '/' + tool('ee').dataRepo, ME = OWNER + '/' + tool('me').dataRepo, FW = OWNER + '/' + tool('fw').dataRepo;
const TOKEN = 'tok-' + LOGIN;   // the fake hub takes the login from it; it must never be printed
const T0 = '2026-01-05T10:00:00.000Z';

// A review as EE, ME, or FW stores it: PL reads only meta and summary.
function review(id, name, board, project, extra) {
  return M.stableStringify({ schema: 1, id, slug: M.slugify(name), meta: { name, board, project, revision: 'A', stage: 'Layout', archived: false, updatedAt: T0, updatedBy: 'Ari Chen' },
    items: {}, sections: {}, comments: {}, custom: {}, reqs: {},
    summary: Object.assign({ v: 1, name, project, number: board, revision: 'A', stage: 'Layout', total: 10, reviewed: 4, pct: 40, issues: { open: { critical: 0, major: 1, minor: 0 }, fixed: 0, waived: 0 }, at: T0, by: 'Ari Chen' }, extra || {}) });
}
function node(id, fields) { return Object.assign({ id, parent: '', order: 1, kind: 'part', name: '', number: '', source: '', ref: null, qty: 1, supplier: '', mpn: '', massG: null, envelopeMm: '', notes: '', createdAt: T0, updatedAt: T0, updatedBy: 'Ari Chen' }, fields); }
function plProject(id, name, nodes, extra) {
  const nmap = {};
  nodes.forEach((n) => { nmap[n.id] = n; });
  return Object.assign({ schema: 1, id, slug: M.slugify(name), createdAt: T0, createdBy: 'Ari Chen',
    meta: { name, client: 'Acme Climate', clientProject: '', number: 'DT-1000', description: '', phase: 'EVT', archived: false, updatedAt: T0, updatedBy: 'Ari Chen' }, nodes: nmap, reqs: {} }, extra || {});
}
const existing = plProject('plclitest1', 'Test Thermostat', [
  node('ntop', { kind: 'assembly', name: 'Test Thermostat' }),
  node('nelec', { kind: 'assembly', name: 'Electronics', parent: 'ntop' }),
  node('nmain', { name: 'Main PCBA', number: 'DT-1042', source: 'ee', ref: { tool: 'ee', id: 'pclimain' }, parent: 'nelec' }),
  node('nscrew', { name: 'Screw', source: 'purchased', parent: 'ntop', order: 2 })
]);
// A product whose waiting Parts had their reviews started from them (summary.plPart), not yet claimed.
const waiting = plProject('plcliwait', 'Waiting Gadget', [
  node('nwtop', { kind: 'assembly', name: 'Waiting Gadget' }),
  node('nwee', { name: 'Gadget Board', source: 'ee', parent: 'nwtop' }),
  node('nwfw', { name: 'Gadget Firmware', source: 'fw', parent: 'nwtop', order: 2 })
]);
const plPart = (n) => ({ plPart: { project: waiting.id, node: n, at: T0 } });
const shared = plProject('plclishared', 'Shared Widget', [node('nsw', { kind: 'assembly', name: 'Shared Widget' })]);

function hub() {
  const h = new FakeHub();
  h.makeRepo(PLDATA, {
    ['projects/' + existing.id + '.json']: M.stableStringify(existing),
    ['projects/' + waiting.id + '.json']: M.stableStringify(waiting),
    'users.json': M.stableStringify({ users: {}, shared: { [shared.id]: { repo: PLSHARED, updatedAt: T0, updatedBy: 'Ari Chen' } } }),
    'README.md': 'test\n'
  }, [LOGIN]);
  h.makeRepo(PLSHARED, { ['projects/' + shared.id + '.json']: M.stableStringify(shared) }, [LOGIN]);
  h.makeRepo(EE, {
    'projects/pclimain.json': review('pclimain', 'Main PCBA', 'DT-1042', 'Test Thermostat'),
    'projects/pclidisp.json': review('pclidisp', 'Display Board', 'DT-1043', 'Test Thermostat'),
    'projects/pcliwait.json': review('pcliwait', 'Gadget Board', 'GB-1', 'Waiting Gadget', plPart('nwee'))
  }, [LOGIN]);
  h.makeRepo(ME, { 'projects/mclihousing.json': review('mclihousing', 'Housing', '2100410-001', 'Test Thermostat', { kind: 'assembly' }) }, [LOGIN]);
  h.makeRepo(FW, { 'projects/fclifw.json': review('fclifw', 'Thermostat Firmware', 'DT-1042-FW', 'Test Thermostat'),
    'projects/fcliwait.json': review('fcliwait', 'Gadget Firmware', 'GB-1-FW', 'Waiting Gadget', plPart('nwfw')) }, [LOGIN]);
  return h;
}

// ── Running the CLI ────────────────────────────────────────
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'signoff-pl-cli-test-'));
let gh = hub();
const printed = [], messages = [];
async function sh(argv, opts) {
  opts = opts || {};
  let o = '', e = '';
  const f = (opts.hub || gh).fetchFor(TOKEN);
  // The fake hub doesn't keep commit messages: note them as they're posted.
  const fetch = (url, init) => { if (init && init.method === 'POST' && /\/git\/commits$/.test(url)) messages.push(JSON.parse(init.body).message); return f(url, init); };
  const code = await cli.run(argv, { env: Object.assign({ SIGNOFF_TOKEN: TOKEN }, opts.env || {}), cwd: TMP, home: TMP,
    out: (s) => { o += s; }, err: (s) => { e += s; }, fetch, gh: false });
  printed.push(o, e);
  return { code, out: o, err: e, json: () => JSON.parse(o) };
}
const fileOf = (full, id) => gh.files(full)['projects/' + id + '.json'];
const docOf = (full, id) => JSON.parse(fileOf(full, id));
const writes = () => gh.calls.filter((c) => !/ GET /.test(c)).length;
const codeOf = (r) => (/--confirm (\w+)/.exec(r.out) || [])[1];
const confirmArgs = (r) => {
  const line = r.out.split('\n').find((l) => /--confirm \w+$/.test(l));
  return line.slice(line.indexOf('.js" ') + 5).match(/"(?:[^"\\]|\\.)*"|\S+/g).map((a) => a[0] === '"' ? a.slice(1, -1).replace(/\\"/g, '"') : a);
};

// ── Tests ──────────────────────────────────────────────────
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
function ok(v, msg) { if (!v) throw new Error(msg || 'expected true'); }
function eq(a, b, msg) { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error((msg || 'not equal') + ': ' + JSON.stringify(a) + ' vs ' + JSON.stringify(b)); }

test('the token comes from the same sources, in the same order, as tools/signoff.js', () => {
  const io = { env: {}, cwd: TMP, home: TMP, gh: false };
  const f1 = path.join(TMP, 'tok1.txt'), f2 = path.join(TMP, 'tok2.txt');
  fs.writeFileSync(f1, 'from-option\n'); fs.writeFileSync(f2, 'from-config\n');
  eq(cli.findToken(Object.assign({}, io, { env: { SIGNOFF_TOKEN: ' from-env ' } }), { 'token-file': f1 }, { tokenFile: f2 }), { token: 'from-env', source: 'SIGNOFF_TOKEN' });
  eq(cli.findToken(io, { 'token-file': f1 }, { tokenFile: f2 }).source, '--token-file');
  const home = fs.mkdtempSync(path.join(TMP, 'home-'));
  fs.mkdirSync(path.join(home, '.signoff'));
  fs.writeFileSync(path.join(home, '.signoff', 'auth.json'), JSON.stringify({ v: 1, login: 'aric', access: 'from-login', refresh: 'r', expiresAt: Date.now() + 3600e3, refreshExpiresAt: Date.now() + 864e5 }));
  eq(cli.findToken(Object.assign({}, io, { home }), {}, { tokenFile: f2 }), { token: 'from-login', source: 'signoff login (@aric)' });
  eq(cli.findToken(Object.assign({}, io, { home }), { 'token-file': f1 }, {}).source, '--token-file', '--token-file skips the sign-in');
  eq(cli.findToken(io, {}, { tokenFile: f2 }).source, 'tokenFile in the config');
});

test('whoami names the login and data access, and never prints the token', async () => {
  const r = await sh(['whoami', '--json']);
  eq(r.code, 0, r.err);
  eq([r.json().login, r.json().dataAccess, r.json().tokenFrom], [LOGIN, true, 'SIGNOFF_TOKEN']);
});

test('list: the data repo’s projects and the shared ones', async () => {
  const r = await sh(['list', '--json']);
  eq(r.code, 0, r.err);
  const rows = r.json().projects;
  eq(rows.map((x) => [x.id, x.repo]), [[shared.id, PLSHARED], [existing.id, PLDATA], [waiting.id, PLDATA]]);
  eq([rows[1].assemblies, rows[1].parts, rows[1].linked], [2, 2, ['ee:pclimain']]);
  ok(/Test Thermostat/.test((await sh(['list'])).out));
});

test('show: the tree, with node ids and links', async () => {
  const r = await sh(['show', 'test thermo']);
  eq(r.code, 0, r.err);
  ok(/▸ Test Thermostat .*ntop/.test(r.out) && /- Main PCBA \[DT-1042\]  → ee:pclimain  nmain/.test(r.out), r.out);
  eq((await sh(['show', 'nothing-like-it'])).code, 2);
});

test('designs: the EE, ME, and FW reviews, and where each is linked', async () => {
  const r = await sh(['designs', '--json']);
  eq(r.code, 0, r.err);
  const d = r.json().designs;
  eq(d.map((x) => x.ref).sort(), ['ee:pclidisp', 'ee:pclimain', 'ee:pcliwait', 'fw:fclifw', 'fw:fcliwait', 'me:mclihousing']);
  eq(d.find((x) => x.ref === 'ee:pcliwait').waitingIn, 'Waiting Gadget (plcliwait, node nwee)');
  eq(d.find((x) => x.ref === 'ee:pclimain').linkedIn, ['Test Thermostat']);
  eq(d.find((x) => x.ref === 'me:mclihousing').kind, 'assembly');
  eq((await sh(['designs', '--tool', 'fw', '--json'])).json().designs.map((x) => x.ref).sort(), ['fw:fclifw', 'fw:fcliwait']);
  ok(/- Gadget Board  \(waiting ee Part/.test((await sh(['show', waiting.id])).out), 'show marks a waiting Part');
});

test('a write needs --dry-run first', async () => {
  const r = await sh(['create', 'Nope']);
  eq(r.code, 2);
  ok(/--dry-run/.test(r.err), r.err);
  eq(writes(), 0);
});

let created = null;
test('create --dry-run shows the project, its ids, and the confirm command, and writes nothing', async () => {
  const r = await sh(['create', 'Test Product', '--client-project', 'Test Thermostat', '--phase', 'dvt', '--number', 'TP-1',
    '--assembly', 'Electronics', '--assembly', 'Firmware', '--link', 'ee:pclidisp@Electronics', '--link', 'fw:fclifw@Firmware', '--link', 'me:mclihousing', '--dry-run']);
  eq(r.code, 0, r.err);
  eq(writes(), 0, 'the dry run wrote');
  ok(/Dry run: create the PL project Test Product \(pl\w+\)/.test(r.out), r.out);
  ok(/phase: DVT/.test(r.out) && /Client project: Test Thermostat/.test(r.out), r.out);
  ok(/Assemblies added \(3\): Test Product \(n\w+\) in the top level \(the product\); Electronics \(n\w+\) in Test Product; Firmware \(n\w+\) in Test Product/.test(r.out), r.out);
  ok(/Parts linked \(3\): Display Board \[DT-1043\] → ee:pclidisp .* in Electronics; Thermostat Firmware .* in Firmware; assembly Housing .* in Test Product/.test(r.out), r.out);
  ok(codeOf(r), 'no code');
  // The same command plans the same ids.
  const again = await sh(['create', 'Test Product', '--client-project', 'Test Thermostat', '--phase', 'dvt', '--number', 'TP-1',
    '--assembly', 'Electronics', '--assembly', 'Firmware', '--link', 'ee:pclidisp@Electronics', '--link', 'fw:fclifw@Firmware', '--link', 'me:mclihousing', '--dry-run']);
  eq(again.out, r.out, 'a second dry run differs');
  created = r;
});

test('create --confirm with a wrong code writes nothing', async () => {
  const args = confirmArgs(created);
  args[args.length - 1] = '0000000000';
  const r = await sh(args);
  eq(r.code, 2);
  ok(/another change/.test(r.err), r.err);
  eq(writes(), 0);
});

test('create --confirm writes exactly what the dry run showed, and reads it back', async () => {
  const r = await sh(confirmArgs(created));
  eq(r.code, 0, r.err);
  ok(/read back: it matches/.test(r.out), r.out);
  const id = /\((pl\w+)\)/.exec(created.out)[1];
  const doc = docOf(PLDATA, id);
  eq(fileOf(PLDATA, id), M.stableStringify(doc), 'stored as the browser stores it');
  eq([doc.meta.name, doc.meta.clientProject, doc.meta.phase, doc.meta.number, doc.meta.updatedBy, doc.createdBy], ['Test Product', 'Test Thermostat', 'DVT', 'TP-1', 'ARIC', 'ARIC']);
  const t = P.tree(doc), top = P.topAssembly(t);
  ok(top && t.nodes[top].name === 'Test Product', 'the top assembly');
  const byName = {};
  P.liveNodes(doc).forEach((n) => { byName[n.name] = n; });
  eq([byName['Display Board'].parent, P.refKey(byName['Display Board'].ref), byName['Display Board'].number, byName['Display Board'].kind], [byName.Electronics.id, 'ee:pclidisp', 'DT-1043', 'part']);
  eq([byName.Housing.kind, byName.Housing.parent, byName.Housing.source], ['assembly', top, 'me'], 'an ME review of an assembly is an assembly');
  eq(byName['Thermostat Firmware'].parent, byName.Firmware.id);
  // Every id the dry run printed is the one written.
  P.liveNodes(doc).forEach((n) => ok(created.out.indexOf(n.id) >= 0, n.id + ' not in the dry run'));
  ok(/^Signoff PL \(command line\): Test Product: created, 3 assemblies added, and 3 Parts linked/.test(messages[messages.length - 1]), messages[messages.length - 1]);
  // Nothing else in the data repo changed.
  eq(fileOf(PLDATA, existing.id), M.stableStringify(existing));
  // The same create again is refused: the name is taken.
  const dup = await sh(['create', 'test product', '--dry-run']);
  eq(dup.code, 2);
  ok(/already a PL project/.test(dup.err), dup.err);
});

test('create: a commit to the data repo after the dry run makes the code stale', async () => {
  const d = await sh(['create', 'Another Product', '--dry-run']);
  eq(d.code, 0, d.err);
  gh.push(PLDATA, Object.assign(gh.files(PLDATA), { 'README.md': 'someone else\n' }));
  const r = await sh(confirmArgs(d));
  eq(r.code, 2);
  ok(/another change/.test(r.err), r.err);
});

test('link: Parts in an existing project, with the merge proof; everything else stays', async () => {
  const before = fileOf(PLDATA, existing.id);
  // A key this copy of PL doesn't know is carried along untouched.
  const theirs = JSON.parse(before);
  theirs.futureField = { from: 'a newer PL' };
  gh.push(PLDATA, Object.assign(gh.files(PLDATA), { ['projects/' + existing.id + '.json']: M.stableStringify(theirs) }));
  const d = await sh(['link', existing.id, 'ee:pclidisp', 'fw:fclifw', '--into', 'electronics', '--dry-run']);
  eq(d.code, 0, d.err);
  ok(/Parts linked \(2\): Display Board .* in Electronics; Thermostat Firmware .* in Electronics/.test(d.out), d.out);
  ok(/Everything else in the file stays exactly as it is on GitHub/.test(d.out), d.out);
  const n = writes(), r = await sh(confirmArgs(d));
  eq(r.code, 0, r.err);
  ok(writes() > n);
  const after = docOf(PLDATA, existing.id);
  eq(after.futureField, theirs.futureField, 'unknown key kept');
  Object.keys(theirs.nodes).forEach((id) => eq(after.nodes[id], theirs.nodes[id], 'node ' + id));
  eq(after.meta, theirs.meta);
  const added = Object.keys(after.nodes).filter((id) => !theirs.nodes[id]).map((id) => after.nodes[id]);
  eq(added.map((x) => [P.refKey(x.ref), x.parent]).sort(), [['ee:pclidisp', 'nelec'], ['fw:fclifw', 'nelec']]);
  eq(added.map((x) => x.order).sort(), [2, 3], 'after the Main PCBA');
});

test('link refuses what the browser wouldn’t: a review already linked, an unknown id, a Part as the place, and Loom', async () => {
  const n = writes();
  for (const [args, why] of [
    [['link', existing.id, 'ee:pclimain', '--dry-run'], /already linked/],
    [['link', existing.id, 'ee:pnosuch', '--dry-run'], /No Signoff EE review/],
    [['link', existing.id, 'me:mclihousing@Main PCBA', '--dry-run'], /is a Part, not an assembly/],
    [['link', existing.id, 'loom:hx1', '--dry-run'], /isn’t a tool/],
    [['link', existing.id, 'pclimain', '--dry-run'], /tool:id/]]) {
    const r = await sh(args);
    eq(r.code, 2, args.join(' ') + ': ' + r.err);
    ok(why.test(r.err), r.err);
  }
  eq(writes(), n);
});

test('add-assembly and rename, by name or node id', async () => {
  let d = await sh(['add-assembly', 'Test Thermostat', 'Firmware', '--dry-run']);
  eq(d.code, 0, d.err);
  ok(/Assemblies added \(1\): Firmware \(n\w+\) in Test Thermostat/.test(d.out), d.out);
  eq((await sh(confirmArgs(d))).code, 0);
  d = await sh(['add-assembly', 'Test Thermostat', 'Firmware', '--dry-run']);
  eq(d.code, 2, 'a second Firmware beside it');
  d = await sh(['rename', existing.id, 'Electronics', 'Boards', '--dry-run']);
  eq(d.code, 0, d.err);
  ok(/Renamed \(1\): assembly “Electronics” → “Boards” \(nelec\)/.test(d.out), d.out);
  const before = docOf(PLDATA, existing.id);
  eq((await sh(confirmArgs(d))).code, 0);
  const after = docOf(PLDATA, existing.id);
  eq([after.nodes.nelec.name, after.nodes.nelec.updatedBy], ['Boards', 'ARIC']);
  Object.keys(before.nodes).filter((id) => id !== 'nelec').forEach((id) => eq(after.nodes[id], before.nodes[id], id));
  eq((await sh(['rename', existing.id, 'ntop', 'Test Thermostat 2', '--dry-run'])).code, 0, 'by id');
  eq((await sh(['rename', existing.id, 'nowhere', 'x', '--dry-run'])).code, 2);
});

test('a shared project is written in its own repo', async () => {
  const d = await sh(['link', 'Shared Widget', 'ee:pclidisp', '--dry-run']);
  eq(d.code, 0, d.err);
  ok(d.out.indexOf(PLSHARED + ' (projects/' + shared.id + '.json)') >= 0, d.out);
  eq((await sh(confirmArgs(d))).code, 0);
  ok(P.liveNodes(docOf(PLSHARED, shared.id)).some((x) => P.refKey(x.ref) === 'ee:pclidisp'));
  ok(!gh.files(PLDATA)['projects/' + shared.id + '.json'], 'not in the data repo');
});

test('someone else’s commit to another file first: written on top of it', async () => {
  const d = await sh(['rename', existing.id, 'Screw', 'Screw, M3', '--dry-run']);
  eq(d.code, 0, d.err);
  gh.raceOnce = () => gh.push(PLDATA, Object.assign(gh.files(PLDATA), { 'README.md': 'raced\n' }));
  const r = await sh(confirmArgs(d));
  eq(r.code, 0, r.err);
  eq(gh.files(PLDATA)['README.md'], 'raced\n', 'their commit kept');
  eq(docOf(PLDATA, existing.id).nodes.nscrew.name, 'Screw, M3');
});

test('the project changed between the dry run and the confirm: refused', async () => {
  const d = await sh(['rename', existing.id, 'nscrew', 'Screw, M4', '--dry-run']);
  const theirs = docOf(PLDATA, existing.id);
  theirs.nodes.nmain = M.stamp(Object.assign({}, theirs.nodes.nmain, { qty: 2 }), 'Sam Patel');
  gh.push(PLDATA, Object.assign(gh.files(PLDATA), { ['projects/' + existing.id + '.json']: M.stableStringify(theirs) }));
  const n = writes(), r = await sh(confirmArgs(d));
  eq(r.code, 2);
  ok(/another change/.test(r.err), r.err);
  eq(writes(), n);
});

test('a file Signoff didn’t write is left alone', async () => {
  const text = JSON.stringify(docOf(PLDATA, existing.id), null, 2);
  gh.push(PLDATA, Object.assign(gh.files(PLDATA), { ['projects/' + existing.id + '.json']: text }));
  const r = await sh(['rename', existing.id, 'nscrew', 'Bolt', '--dry-run']);
  eq(r.code, 2);
  ok(/wasn’t written by Signoff/.test(r.err), r.err);
});

test('a review started from a waiting Part: link fills that Part in, and no other project may link it', async () => {
  const n = writes();
  let r = await sh(['link', shared.id, 'ee:pcliwait', '--dry-run']);   // (the earlier test left the other one unwritable)
  eq(r.code, 2);
  ok(/waiting Part of the PL project Waiting Gadget \(plcliwait, node nwee\)/.test(r.err), r.err);
  r = await sh(['create', 'Another Gadget', '--link', 'fw:fcliwait', '--dry-run']);
  eq(r.code, 2, 'create too');
  ok(/Waiting Gadget/.test(r.err), r.err);
  eq(writes(), n);
  const d = await sh(['link', waiting.id, 'ee:pcliwait', '--dry-run']);
  eq(d.code, 0, d.err);
  ok(/Waiting Parts linked to the review started from them \(1\): Gadget Board \(nwee\) → ee:pcliwait/.test(d.out) && !/Parts linked \(/.test(d.out), d.out);
  eq((await sh(confirmArgs(d))).code, 0);
  const after = docOf(PLDATA, waiting.id);
  eq([P.refKey(after.nodes.nwee.ref), Object.keys(after.nodes).length, after.nodes.nwee.updatedBy], ['ee:pcliwait', 3, 'ARIC'], 'the Part itself, no new node');
  eq(M.stableStringify(after.meta), M.stableStringify(waiting.meta), 'meta untouched');
});

test('claim links every waiting Part, as the browser does at each sync', async () => {
  const d = await sh(['claim', 'Waiting Gadget', '--dry-run']);
  eq(d.code, 0, d.err);
  ok(/\(1\): Gadget Firmware \(nwfw\) → fw:fcliwait/.test(d.out), d.out);
  eq((await sh(confirmArgs(d))).code, 0);
  eq(P.refKey(docOf(PLDATA, waiting.id).nodes.nwfw.ref), 'fw:fcliwait');
  const again = await sh(['claim', 'Waiting Gadget', '--dry-run']);
  eq(again.code, 2);
  ok(/No Part .* is waiting/.test(again.err), again.err);
});

test('set edits the project details, field by field', async () => {
  const before = docOf(PLDATA, waiting.id);
  let d = await sh(['set', waiting.id, 'name', 'Renamed Gadget', '--dry-run']);
  eq(d.code, 0, d.err);
  ok(/Project details changed \(1\): name “Waiting Gadget” → “Renamed Gadget”/.test(d.out), d.out);
  eq((await sh(confirmArgs(d))).code, 0);
  d = await sh(['set', 'Renamed Gadget', 'client-project', 'Gadget Line', '--dry-run']);
  eq((await sh(confirmArgs(d))).code, 0, d.err);
  d = await sh(['set', 'Renamed Gadget', 'phase', 'pvt', '--dry-run']);
  eq((await sh(confirmArgs(d))).code, 0, d.err);
  const after = docOf(PLDATA, waiting.id);
  eq([after.meta.name, after.meta.clientProject, after.meta.phase, after.meta.updatedBy], ['Renamed Gadget', 'Gadget Line', 'PVT', 'ARIC']);
  eq(after.slug, before.slug, 'the slug stays');
  eq(after.nodes, before.nodes, 'nodes untouched');
  Object.keys(before.meta).forEach((k) => { if (['name', 'clientProject', 'phase', 'updatedAt', 'updatedBy'].indexOf(k) < 0) eq(after.meta[k], before.meta[k], 'meta.' + k); });
  ok(/: Renamed Gadget: phase changed/.test(messages[messages.length - 1]), messages[messages.length - 1]);
  for (const [args, why] of [[['set', waiting.id, 'phase', 'MP'], /isn’t a build phase/], [['set', waiting.id, 'name', ' '], /can’t be empty/],
    [['set', waiting.id, 'name', 'Test Thermostat'], /already a PL project/], [['set', waiting.id, 'colour', 'red'], /Which field/], [['set', waiting.id, 'phase', 'PVT'], /already/]]) {
    const r = await sh(args.concat(['--dry-run']));
    eq(r.code, 2, args.join(' '));
    ok(why.test(r.err), r.err);
  }
});

test('set takes several fields and --claim in one write', async () => {
  const h = hub();
  const d = await sh(['set', waiting.id, 'name', 'One Write Gadget', 'number', 'OW-1', '--claim', '--dry-run'], { hub: h });
  eq(d.code, 0, d.err);
  ok(/Project details changed \(2\): name “Waiting Gadget” → “One Write Gadget”; number “DT-1000” → “OW-1”/.test(d.out) && /Waiting Parts linked .* \(2\)/.test(d.out), d.out);
  const r = await sh(confirmArgs(d), { hub: h });
  eq(r.code, 0, r.err);
  const after = JSON.parse(h.files(PLDATA)['projects/' + waiting.id + '.json']);
  eq([after.meta.name, after.meta.number, P.refKey(after.nodes.nwee.ref), P.refKey(after.nodes.nwfw.ref)], ['One Write Gadget', 'OW-1', 'ee:pcliwait', 'fw:fcliwait']);
  eq((await sh(['set', waiting.id, 'name', 'A', 'name', 'B', '--dry-run'], { hub: h })).code, 2, 'a field twice');
});

test('a token that can’t open the data repo can’t create a project', async () => {
  const h = hub();
  h.repos[PLDATA].collaborators = [];
  const r = await sh(['create', 'Contractor Product', '--dry-run'], { hub: h });
  eq(r.code, 2);
  ok(/Only an FTE/.test(r.err), r.err);
});

test('skill prints the guide', async () => {
  const r = await sh(['skill']);
  eq(r.code, 0, r.err);
  ok(/--dry-run/.test(r.out) && r.out.indexOf(cli.PL_ROOT.replace(/\\/g, '/') + '/tools/signoff_pl.js') >= 0, r.out);
});

test('apply: assemblies, moves, and a rename as one write; an edit to the file makes the code stale', async () => {
  const h = hub();
  const file = path.join(TMP, 'steps.json');
  const steps = [
    { op: 'assembly', name: 'Gadget', number: 'G-1', into: '/' },
    { op: 'assembly', name: 'Boards', into: 'Gadget' },
    { op: 'move', node: 'nwtop', into: 'Boards' },
    { op: 'move', node: 'Gadget Firmware', into: 'Gadget' },
    { op: 'rename', node: 'nwee', name: 'Gadget Main Board' }
  ];
  fs.writeFileSync(file, JSON.stringify(steps));
  const d = await sh(['apply', waiting.id, file, '--dry-run'], { hub: h });
  eq(d.code, 0, d.err);
  ok(/Assemblies added \(2\): Gadget \(n\w+\) in the top level; Boards \(n\w+\) in Gadget/.test(d.out), d.out);
  ok(/Moved \(2\): Waiting Gadget \(nwtop\) from the top level to Boards; Gadget Firmware \(nwfw\) from Waiting Gadget to Gadget/.test(d.out), d.out);
  ok(/Renamed \(1\): part “Gadget Board” → “Gadget Main Board” \(nwee\)/.test(d.out), d.out);
  fs.writeFileSync(file, JSON.stringify(steps.slice(0, 4)));
  eq((await sh(confirmArgs(d), { hub: h })).code, 2, 'a changed file');
  fs.writeFileSync(file, JSON.stringify(steps));
  const r = await sh(confirmArgs(d), { hub: h });
  eq(r.code, 0, r.err);
  const after = JSON.parse(h.files(PLDATA)['projects/' + waiting.id + '.json']), t = P.tree(after);
  const g = P.topAssembly(t);
  eq([t.nodes[g].name, t.nodes[g].number], ['Gadget', 'G-1']);
  const boards = t.children[g].find((id) => t.nodes[id].name === 'Boards');
  eq([after.nodes.nwtop.parent, after.nodes.nwfw.parent, after.nodes.nwee.parent, after.nodes.nwee.name], [boards, g, 'nwtop', 'Gadget Main Board']);
  eq(M.stableStringify(after.meta), M.stableStringify(waiting.meta), 'meta untouched');
  for (const [st, why] of [[[{ op: 'move', node: 'nwtop', into: 'nwee' }], /is a Part/], [[{ op: 'move', node: 'Boards', into: 'nwtop' }], /inside itself/], [[{ op: 'nope' }], /“op” is one of/]]) {
    fs.writeFileSync(file, JSON.stringify(st));
    const x = await sh(['apply', waiting.id, file, '--dry-run'], { hub: h });
    eq(x.code, 2, JSON.stringify(st));
    ok(why.test(x.err), x.err);
  }
  const m = await sh(['move', waiting.id, 'Gadget Firmware', '--into', 'Boards', '--dry-run'], { hub: h });
  ok(/Moved \(1\): Gadget Firmware \(nwfw\) from Gadget to Boards/.test(m.out), m.out + m.err);
});

test('requests: a few at a time, and a rate-limited reply waits and tries again', async () => {
  let live = 0, peak = 0, calls = 0;
  const slept = [];
  const inner = async (url) => {
    live++; peak = Math.max(peak, live); calls++;
    await new Promise((r) => setTimeout(r, 2));
    live--;
    if (url === 'limited' && calls < 3) return { ok: false, status: 403, headers: { get: () => null }, text: async () => '{"message":"You have exceeded a secondary rate limit"}' };
    if (url === 'denied') return { ok: false, status: 403, headers: { get: () => null }, text: async () => '{"message":"Must have admin rights"}' };
    return { ok: true, status: 200, text: async () => '"' + url + '"' };
  };
  const f = cli.politeFetch(inner, { max: 3, sleep: async (ms) => { slept.push(ms); } });
  const got = await Promise.all(Array.from({ length: 12 }, (x, i) => f('u' + i).then((r) => r.text())));
  eq(got[11], '"u11"');
  ok(peak <= 3, 'peak ' + peak);
  calls = 0;
  const r = await f('limited');
  eq([r.status, slept.length], [200, 2], 'retried after waiting');
  const d = await f('denied');
  eq([d.status, JSON.parse(await d.text()).message], [403, 'Must have admin rights'], 'other refusals pass through, text intact');
});

test('nothing printed the token', () => {
  ok(printed.every((s) => s.indexOf(TOKEN) < 0), 'token printed');
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(); } catch (err) { failed++; console.log('FAIL ' + t.name + '\n     ' + (err && err.stack || err)); }
  }
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log((failed ? 'FAIL' : 'PASS') + ' ' + (tests.length - failed) + '/' + tests.length + ' (Signoff PL command line)');
  process.exitCode = failed ? 1 : 0;
})();
