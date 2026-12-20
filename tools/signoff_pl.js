/* signoff_pl: Signoff PL projects from the command line (docs/cli.md).

   For people, and assistants such as Claude, who work in a terminal. It runs PL's own code
   (assets/config.js, the vendored engine model.js and github.js, pl.js, and reader.js), so a project
   it writes is exactly what the browser would write. Node 20 or later; no packages.

     node tools/signoff_pl.js whoami                 the token's login, and whether it opens PL's data repo
     node tools/signoff_pl.js list [--all]           PL projects: id, name, client project, phase, and Parts
     node tools/signoff_pl.js show <project>         one project's tree: assemblies and Parts, with node ids
     node tools/signoff_pl.js designs [--tool ee|me|fw] [--project P]
                                                     the EE, ME, and FW reviews a Part can link, by id
     node tools/signoff_pl.js create <name> [--client C] [--number N] [--client-project P] [--phase EVT]
                                    [--description D] [--assembly A]... [--link ee:<id>[@A]]...
     node tools/signoff_pl.js add-assembly <project> <name> [--into <assembly>]
     node tools/signoff_pl.js link <project> <tool:id>... [--into <assembly>]   (or tool:id@assembly)
     node tools/signoff_pl.js claim <project>        link each waiting Part to the review started from it
     node tools/signoff_pl.js move <project> <node>... --into <assembly>
     node tools/signoff_pl.js apply <project> <steps.json>   several edits as one write (docs/cli.md)
     node tools/signoff_pl.js rename <project> <node> <new name>
     node tools/signoff_pl.js set <project> <name|client|number|client-project|phase|description> <value> [<field> <value>]... [--claim]
     node tools/signoff_pl.js skill                  how an assistant should use it (printed)

   Every command that writes takes --dry-run, which shows the change and prints a code, then the
   same command with --confirm <code>, which commits exactly that change. Like the browser's sync it
   merges with the file on GitHub (pl.js merge), proves that nothing but the nodes it writes (and,
   for a new project, nothing at all but the new file) changes, commits with force: false, and
   reads the file back. New ids come from the code, so the confirm writes the ids the dry run showed.

   <project> is a PL project's id, slug, or name (or enough of it to be unique). <node> and
   <assembly> are a node id, or an assembly's (or Part's) name. Options: --json, --config <file>,
   --token-file <file>.

   The token comes from SIGNOFF_TOKEN, --token-file, `signoff login` (~/.signoff/auth.json, made by
   Signoff EE's, ME's, or FW's tools/signoff.js), the config's tokenFile, ee_tools_token.txt beside
   the tool folders, or `gh auth token`, in that order: the same as tools/signoff.js. It is never
   printed. The config is ~/.signoff/config.json (or the file SIGNOFF_CONFIG names):
     { "name": "Name to stamp edits with", "tokenFile": "path" }

   PL projects hold client data. This command line writes nothing to disk; never copy its output
   into a public repo. */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');
const crypto = require('crypto');
const childProcess = require('child_process');

const PL_ROOT = path.resolve(__dirname, '..');
// The Signoff review tools a Part can link from here. Loom's harnesses, purchased Parts, and the
// rest of a Part's fields are left to the browser.
const LINKABLE = ['ee', 'me', 'fw'];

const USAGE = [
  'signoff_pl: Signoff PL projects from the command line (docs/cli.md)',
  '',
  '  node tools/signoff_pl.js whoami',
  '  node tools/signoff_pl.js list [--all]',
  '  node tools/signoff_pl.js show <project>',
  '  node tools/signoff_pl.js designs [--tool ee|me|fw] [--project P]',
  '  node tools/signoff_pl.js create <name> [--client C] [--number N] [--client-project P] [--phase EVT]',
  '                                 [--description D] [--assembly A]... [--link ee:<id>[@A]]...',
  '  node tools/signoff_pl.js add-assembly <project> <name> [--into <assembly>]',
  '  node tools/signoff_pl.js link <project> <tool:id[@assembly]>... [--into <assembly>]',
  '  node tools/signoff_pl.js claim <project>',
  '  node tools/signoff_pl.js move <project> <node>... --into <assembly>',
  '  node tools/signoff_pl.js apply <project> <steps.json>',
  '  node tools/signoff_pl.js rename <project> <node> <new name>',
  '  node tools/signoff_pl.js set <project> <name|client|number|client-project|phase|description> <value> [<field> <value>]... [--claim]',
  '  node tools/signoff_pl.js skill',
  '',
  'A command that writes needs --dry-run first, then the same command with --confirm <code>.',
  'Options: --json, --config <file>, --token-file <file>.',
  ''
].join('\n');

class CliError extends Error {
  constructor(message, code) { super(message); this.code = code || 1; }
}

// ── PL's code ──────────────────────────────────────────────
// Loaded once per process into the global scope (window = globalThis), in index.html's order.
let ENGINE = null;
function loadEngine(assetsDir) {
  if (ENGINE) return ENGINE;
  const dir = path.resolve(assetsDir || path.join(PL_ROOT, 'assets'));
  globalThis.window = globalThis;
  ['config.js', 'vendor/model.js', 'vendor/github.js', 'pl.js', 'reader.js'].forEach((f) => {
    const file = path.join(dir, f);
    if (!fs.existsSync(file)) throw new CliError('Missing ' + file + '. Run this from the signoff_pl folder.');
    vm.runInThisContext(fs.readFileSync(file, 'utf8'), { filename: file });
  });
  const S = globalThis.Signoff;
  ENGINE = { S, C: S.config, M: S.model, P: S.pl, dir };
  return ENGINE;
}

function nodeFetch(url, opts) {
  const o = Object.assign({}, opts);
  delete o.cache;
  return fetch(url, o);
}

// GitHub limits bursts (its secondary rate limit), and PL's reader asks for every review file at once.
// So at most a few requests are in flight, and a rate-limited reply waits (Retry-After, or up to a
// minute) and tries again, up to 5 times. sleep is injectable for the tests.
function politeFetch(inner, opts) {
  opts = opts || {};
  const max = opts.max || 4, sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  let active = 0;
  const queue = [];
  const next = () => { if (active < max && queue.length) { active++; queue.shift()(); } };
  async function attempt(url, init) {
    for (let n = 0; ; n++) {
      const res = await inner(url, init);
      if ((res.status !== 403 && res.status !== 429) || n >= 5) return res;
      const text = await res.text();
      if (!/rate limit/i.test(text)) return { ok: res.ok, status: res.status, headers: res.headers, text: () => Promise.resolve(text), json: () => Promise.resolve(JSON.parse(text)) };
      const after = Number(res.headers && res.headers.get && res.headers.get('retry-after'));
      await sleep(after > 0 ? Math.min(after, 120) * 1000 : Math.min(60000, 5000 * Math.pow(2, n)));
    }
  }
  return (url, init) => new Promise((resolve, reject) => {
    queue.push(() => attempt(url, init).then(resolve, reject).finally(() => { active--; next(); }));
    next();
  });
}

// ── Settings and the token (the same sources and order as tools/signoff.js) ──
function readConfig(io, opts) {
  const file = opts.config || io.env.SIGNOFF_CONFIG || path.join(io.home, '.signoff', 'config.json');
  if (!fs.existsSync(file)) {
    if (opts.config) throw new CliError('No config at ' + file);
    return {};
  }
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (e) { throw new CliError('Can’t read ' + file + ': ' + e.message); }
}

function readSignIn(io) {
  try {
    const a = JSON.parse(fs.readFileSync(path.join(io.home, '.signoff', 'auth.json'), 'utf8'));
    return a && a.v === 1 && a.access && a.refresh ? a : null;
  } catch (e) { return null; }
}

function findToken(io, opts, config) {
  if (io.env.SIGNOFF_TOKEN && io.env.SIGNOFF_TOKEN.trim()) return { token: io.env.SIGNOFF_TOKEN.trim(), source: 'SIGNOFF_TOKEN' };
  const files = [];
  if (opts['token-file']) files.push([opts['token-file'], '--token-file']);
  if (!opts['token-file']) {
    // Renewing it is tools/signoff.js's job: any of its commands renews a sign-in near its end.
    const a = readSignIn(io);
    if (a && a.expiresAt > Date.now()) return { token: a.access, source: 'signoff login (@' + a.login + ')' };
  }
  if (config.tokenFile) files.push([config.tokenFile, 'tokenFile in the config']);
  files.push([path.join(path.dirname(PL_ROOT), 'ee_tools_token.txt'), 'ee_tools_token.txt beside the tool folders']);
  for (const [file, source] of files) {
    const f = path.resolve(io.cwd, file);
    if (fs.existsSync(f)) {
      const t = fs.readFileSync(f, 'utf8').trim();
      if (t) return { token: t, source };
    }
  }
  if (io.gh !== false) {
    try {
      const t = childProcess.execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (t) return { token: t, source: 'gh auth token' };
    } catch (e) { /* no gh, or not signed in */ }
  }
  throw new CliError('No GitHub token. Run `node tools/signoff.js login` in Signoff EE, ME, or FW, or set SIGNOFF_TOKEN, pass --token-file, put tokenFile in ~/.signoff/config.json, or sign in with `gh auth login`.');
}

function github(ctx) {
  if (ctx.gh) return ctx.gh;
  const { S, C, P } = ctx.eng, tok = findToken(ctx.io, ctx.opts, ctx.config), fetchImpl = politeFetch(ctx.io.fetch || nodeFetch, { sleep: ctx.io.sleep });
  ctx.gh = {
    tokenSource: tok.source,
    account: new S.GitHubAccount(tok.token, fetchImpl),
    store(full) {
      const [owner, repo] = full.split('/');
      return new S.GitHubStore({ owner, repo, branch: 'main', dataPath: '', token: tok.token, merge: P.merge }, fetchImpl);
    },
    // Only the tools asked for (every linkable one by default): fewer reads, and GitHub rate-limits bursts.
    reader(ids) { return new S.PLReader({ owner: C.repos.owner, branch: 'main', tools: C.tools.filter((t) => (ids || LINKABLE).indexOf(t.id) >= 0), token: tok.token, fetch: fetchImpl }); }
  };
  return ctx.gh;
}

async function userName(ctx) {
  if (ctx.config.name) return ctx.config.name;
  const u = await github(ctx).account.user();
  return u.name || u.login || 'signoff_pl CLI';
}

const denied = (err) => err && (err.status === 404 || err.status === 403);
const isProjectFile = (e) => e.type === 'blob' && /^projects\/[^/]+\.json$/.test(e.path);
const idOfPath = (p) => p.slice('projects/'.length).replace(/\.json$/, '');
const clone = (o) => JSON.parse(JSON.stringify(o));
const norm = (v) => String(v == null ? '' : v).trim();
function plural(n, one, many) { return n + ' ' + (n === 1 ? one : (many || one + 's')); }
function joinAnd(list) { return list.length < 3 ? list.join(' and ') : list.slice(0, -1).join(', ') + ', and ' + list[list.length - 1]; }
const slash = (p) => String(p).replace(/\\/g, '/');

// ── Reading PL projects ────────────────────────────────────
// Every PL project this token reaches, as the browser's sync finds them (share.js syncAll): the data
// repo, with its roster's shared map, and each shared repo; a token that can't open the data repo
// lists review-pl-* repos instead. A file whose id doesn't match its name is skipped.
async function gather(ctx) {
  const { C, M } = ctx.eng, gh = github(ctx), owner = C.repos.owner, dataFull = owner + '/' + C.repos.dataRepo;
  const out = { fte: false, dataRepo: dataFull, dataSnap: null, roster: null, projects: [], errors: [] };
  async function readRepo(full, store, snap, keep) {
    for (const e of snap.entries.filter(isProjectFile)) {
      const id = idOfPath(e.path);
      if (!keep(id)) continue;
      const text = await store.blob(e.sha);
      let doc = null;
      try { doc = JSON.parse(text); } catch (err) { /* unreadable: skipped */ }
      if (!doc || typeof doc !== 'object' || doc.id !== id || !doc.meta || !doc.nodes) { out.errors.push({ repo: full, message: e.path + ' isn’t a readable PL project, so it was skipped' }); continue; }
      out.projects.push({ repo: full, path: e.path, sha: e.sha, text, doc });
    }
  }
  const data = gh.store(dataFull);
  try {
    const snap = await data.snapshot();
    out.fte = true; out.dataSnap = snap;
    const r = snap.entries.find((e) => e.type === 'blob' && e.path === 'users.json');
    if (r) { try { out.roster = JSON.parse(await data.blob(r.sha)); } catch (e) { out.roster = null; } }
    await readRepo(dataFull, data, snap, (id) => !M.sharedRepo(out.roster, id));
  } catch (err) {
    if (!denied(err)) throw err;
  }
  let repos;
  if (out.fte) {
    repos = [];
    Object.keys((out.roster && out.roster.shared) || {}).forEach((id) => { const r = M.sharedRepo(out.roster, id); if (r && repos.indexOf(r) < 0) repos.push(r); });
  } else {
    repos = (await gh.account.listRepos(owner, C.repos.prefix)).map((n) => owner + '/' + n);
  }
  for (const full of repos) {
    try {
      const store = gh.store(full), snap = await store.snapshot();
      await readRepo(full, store, snap, (id) => !out.fte || M.sharedRepo(out.roster, id).toLowerCase() === full.toLowerCase());
    } catch (err) {
      out.errors.push({ repo: full, message: denied(err) ? 'no access' : err.message });
    }
  }
  return out;
}

function pickProject(projects, q) {
  const low = String(q).toLowerCase();
  const name = (r) => String(r.doc.meta.name || '').toLowerCase();
  const tries = [(r) => r.doc.id === q, (r) => String(r.doc.slug || '').toLowerCase() === low, (r) => name(r) === low,
    (r) => name(r).includes(low) || String(r.doc.slug || '').includes(low)];
  for (const t of tries) {
    const hits = projects.filter(t);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) throw new CliError('“' + q + '” matches ' + hits.length + ' PL projects: ' + hits.map((r) => r.doc.meta.name + ' (' + r.doc.id + ')').join(', ') + '. Use the id.', 2);
  }
  throw new CliError('No PL project matches “' + q + '”. `list` shows them.', 2);
}

// A node by id, else by name (case-insensitive; an assembly first when `assembly`).
function pickNode(P, doc, q, assembly) {
  const live = P.liveNodes(doc), low = norm(q).toLowerCase();
  const byId = live.find((n) => n.id === q);
  if (byId) return byId;
  const named = live.filter((n) => norm(n.name).toLowerCase() === low), asm = named.filter((n) => n.kind === 'assembly');
  const hits = assembly && asm.length ? asm : named;
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new CliError('“' + q + '” names ' + hits.length + ' nodes in ' + doc.meta.name + ': ' + hits.map((n) => n.name + ' (' + n.id + ')').join(', ') + '. Use the id.', 2);
  throw new CliError('No ' + (assembly ? 'assembly' : 'node') + ' “' + q + '” in ' + doc.meta.name + '. `show ' + doc.id + '` lists them.', 2);
}

// The EE, ME, and FW reviews, as PL's reader sees them (meta and summary only).
async function designIndex(ctx, ids) {
  if (!ctx.index) ctx.index = await github(ctx).reader(ids).refresh(null);
  return ctx.index;
}

// Just the reviews named (link), without reading every review: each tool's data repo tree and its
// roster's shared map say where a review lives (as the reader decides: a shared review counts only in
// the repo its map names), then one file each. Entries are cleaned as the reader cleans them.
async function designsByRef(ctx, refs) {
  const { S, C, M } = ctx.eng, gh = github(ctx), owner = C.repos.owner, out = { entries: {}, errors: [] };
  const byTool = {};
  refs.forEach((r) => { (byTool[r.tool] = byTool[r.tool] || []).push(r.id); });
  for (const toolId of Object.keys(byTool)) {
    const tool = C.tools.find((t) => t.id === toolId);
    if (!tool) continue;
    try {
      const dataFull = owner + '/' + tool.dataRepo, data = gh.store(dataFull), snap = await data.snapshot();
      const people = snap.entries.find((e) => e.type === 'blob' && e.path === 'users.json');
      let roster = null;
      if (people) { try { roster = JSON.parse(await data.blob(people.sha)); } catch (e) { roster = null; } }
      for (const id of byTool[toolId]) {
        const full = M.sharedRepo(roster, id) || dataFull, store = full === dataFull ? data : gh.store(full);
        const sn = full === dataFull ? snap : await store.snapshot();
        const e = sn.entries.find((x) => x.type === 'blob' && x.path === 'projects/' + id + '.json');
        if (!e) continue;
        let doc = null;
        try { doc = JSON.parse(await store.blob(e.sha)); } catch (err) { doc = null; }
        if (!doc || doc.id !== id || !doc.meta) continue;
        const m = doc.meta, key = toolId + ':' + id;
        out.entries[key] = S.plReader.cleanIndex({ entries: { [key]: { tool: toolId, repo: full, path: e.path, sha: e.sha, id, name: m.name,
          number: m.board || m.number, revision: m.revision, stage: m.stage, archived: m.archived || m.deleted, summary: doc.summary } } }).entries[key];
      }
    } catch (err) {
      out.errors.push({ tool: toolId, repo: owner + '/' + tool.dataRepo, message: err.message });
    }
  }
  return out;
}

// ── Planning a write ───────────────────────────────────────
// A write is planned twice: by --dry-run, which prints it and a code, and by --confirm <code>,
// which commits only if the plan comes out with the same code. The code covers the command, the
// file it writes as it is on GitHub now (or, for a new project, the data repo's head), the reviews it
// links, and the name edits are stamped with. New ids are made from it, so they match too.

function codeOf(parts) {
  const h = crypto.createHash('sha256');
  parts.forEach((v) => h.update(String(v) + '\0'));
  return h.digest('hex');
}
// Ids like M.uid's: the prefix, then lowercase letters and digits, here from the code.
function idMaker(seed) {
  let n = 0;
  return (prefix) => prefix + BigInt('0x' + codeOf([seed, 'id', n++]).slice(0, 16)).toString(36).padStart(12, '0').slice(0, 12);
}

// The project details `set` edits: [key on the command line, field in doc.meta].
const PL_META = [['name', 'name'], ['client', 'client'], ['number', 'number'], ['client-project', 'clientProject'], ['phase', 'phase'], ['description', 'description']];

// Apply ops to a project document (a copy). ops: { op: 'assembly', name, into } | { op: 'link',
// tool, id, into } | { op: 'rename', node, name } | { op: 'claim' } | { op: 'meta', key, value }.
// others: every PL project's document, to find Parts waiting elsewhere. Returns the changes for the
// report, the node ids written, and whether meta was.
function applyOps(ctx, doc, ops, user, newId, index, others) {
  const { P, C, M } = ctx.eng, changes = { assemblies: [], parts: [], claimed: [], renamed: [], moved: [], meta: [] }, touched = new Set();
  let metaTouched = false;
  // A waiting (planned) Part takes the review that was started from it, as the browser's claimAll does.
  const claim = (id, d) => {
    const n = doc.nodes[id];
    doc.nodes[id] = M.stamp(Object.assign({}, n, { ref: { tool: d.tool, id: d.id } }), user);
    touched.add(id);
    changes.claimed.push({ id, name: n.name, ref: d.tool + ':' + d.id, review: d.name || d.id });
  };
  const intoOf = (q) => {
    if (q === '/') return '';   // the top level itself
    if (q == null || q === '') return P.topAssembly(P.tree(doc));
    const n = pickNode(P, doc, q, true);
    if (n.kind !== 'assembly') throw new CliError('“' + n.name + '” is a Part, not an assembly: Parts go inside assemblies.', 2);
    return n.id;
  };
  const where = (parent) => parent ? doc.nodes[parent].name : 'the top level';
  ops.forEach((o) => {
    if (o.op === 'assembly') {
      const name = norm(o.name);
      if (!name) throw new CliError('An assembly needs a name.', 2);
      const parent = intoOf(o.into);
      const t = P.tree(doc), sibs = parent ? (t.children[parent] || []) : t.roots;
      if (sibs.some((id) => t.nodes[id].kind === 'assembly' && norm(t.nodes[id].name).toLowerCase() === name.toLowerCase())) {
        throw new CliError('“' + where(parent) + '” already has an assembly “' + name + '”.', 2);
      }
      const n = P.newNode(doc, { id: newId(C.ids.node || 'n'), kind: 'assembly', name, number: norm(o.number), parent }, user);
      doc.nodes[n.id] = n; touched.add(n.id);
      changes.assemblies.push({ id: n.id, name, in: where(parent) });
    } else if (o.op === 'link') {
      if (LINKABLE.indexOf(o.tool) < 0) throw new CliError('“' + o.tool + '” isn’t a tool a Part can link from here. Use ' + joinAnd(LINKABLE.map((t) => t + ':<review id>')) + '.', 2);
      const d = index.entries[o.tool + ':' + o.id];
      if (!d) throw new CliError('No ' + P.toolById(o.tool).name + ' review with the id “' + o.id + '” that this token reaches. `designs --tool ' + o.tool + '` lists them.', 2);
      const already = P.liveNodes(doc).find((n) => P.refKey(n.ref) === o.tool + ':' + o.id);
      if (already) throw new CliError(d.name + ' (' + o.tool + ':' + o.id + ') is already linked in ' + doc.meta.name + ', as “' + already.name + '” (' + already.id + ').', 2);
      const pp = d.summary && d.summary.plPart;
      if (pp && pp.project === doc.id) {
        const w = doc.nodes[pp.node];
        if (w && !w.deleted && w.kind === 'part' && !w.ref && w.source === o.tool) { claim(w.id, d); return; }
      }
      if (P.claimedElsewhere(d.summary, (others || []).filter((x) => x.id !== doc.id), o.tool)) {
        const home = others.find((x) => x.id === pp.project);
        throw new CliError(d.name + ' (' + o.tool + ':' + o.id + ') was started from a waiting Part of the PL project ' + home.meta.name + ' (' + home.id + ', node ' + pp.node + '), ' +
          'which links it at PL’s next sync. Linking it here too would put it in both products. Link it there (`claim ' + home.id + '`), or remove that Part in the browser first.', 2);
      }
      const parent = intoOf(o.into), asm = P.isAssemblyDesign(d);
      // As the browser's designPart: the review's name and number; a review of an assembly makes an assembly.
      const n = P.newNode(doc, { id: newId(C.ids.node || 'n'), kind: asm ? 'assembly' : 'part', name: d.name || d.id, number: d.number || '', parent,
        source: o.tool, ref: { tool: o.tool, id: d.id }, qty: 1 }, user);
      doc.nodes[n.id] = n; touched.add(n.id);
      changes.parts.push({ id: n.id, name: n.name, number: n.number, ref: o.tool + ':' + d.id, kind: n.kind, in: where(parent), archived: !!d.archived,
        project: (d.summary && d.summary.project) || '' });
    } else if (o.op === 'claim') {
      const found = P.claimFor(doc, index);
      Object.keys(found).forEach((id) => claim(id, index.entries[found[id]]));
      if (!Object.keys(found).length) throw new CliError('No Part of ' + doc.meta.name + ' is waiting for a review that was started from it.', 2);
    } else if (o.op === 'meta') {
      const pair = PL_META.find((x) => x[0] === o.key);
      if (!pair) throw new CliError('Which field? `set <project> <' + PL_META.map((x) => x[0]).join('|') + '> <value>`', 2);
      const f = pair[1], from = doc.meta[f] == null ? '' : String(doc.meta[f]);
      let to = norm(o.value);
      if (f === 'name' && !to) throw new CliError('The product name can’t be empty.', 2);
      if (f === 'name' && to.length > 120) throw new CliError('The product name is longer than 120 characters.', 2);
      if (f === 'name' && (others || []).some((x) => x.id !== doc.id && !x.meta.deleted && norm(x.meta.name).toLowerCase() === to.toLowerCase())) {
        throw new CliError('There is already a PL project called ' + to + '.', 2);
      }
      if (f === 'phase') {
        const hit = (C.phases || []).find((x) => x.toLowerCase() === to.toLowerCase());
        if (!hit) throw new CliError('“' + to + '” isn’t a build phase. Use one of: ' + (C.phases || []).join(', ') + '.', 2);
        to = hit;
      }
      if (to === from) throw new CliError('The ' + o.key + ' is already “' + from + '”.', 2);
      // As the browser's Project details: the fields, then the stamp (touch).
      doc.meta = M.stamp(Object.assign({}, doc.meta, { [f]: to }), user);
      metaTouched = true;
      changes.meta.push({ key: o.key, field: f, from, to });
    } else if (o.op === 'move') {
      const n = pickNode(P, doc, o.node, false), parent = intoOf(o.into || '');
      if ((n.parent || '') === parent) throw new CliError('“' + n.name + '” is already in ' + where(parent) + '.', 2);
      if (!P.canMove(P.tree(doc), n.id, parent)) throw new CliError('“' + n.name + '” can’t go inside itself.', 2);
      // As the browser's move: the new parent, and the last place among its children.
      doc.nodes[n.id] = M.stamp(Object.assign({}, n, { parent, order: P.nextOrder(doc, parent) }), user);
      touched.add(n.id);
      changes.moved.push({ id: n.id, name: n.name, from: where(n.parent || ''), to: where(parent) });
    } else if (o.op === 'rename') {
      const name = norm(o.name);
      if (!name) throw new CliError('The new name can’t be empty.', 2);
      const n = pickNode(P, doc, o.node, true);
      if (n.name === name) throw new CliError('“' + n.name + '” already has that name.', 2);
      changes.renamed.push({ id: n.id, kind: n.kind, from: n.name, to: name });
      doc.nodes[n.id] = ctx.eng.M.stamp(Object.assign({}, n, { name }), user);
      touched.add(n.id);
    }
  });
  return { changes, touched, meta: metaTouched };
}

// Where two project documents differ, apart from the given node ids and meta when `meta`.
// Every top-level key counts: pl.js merge carries along keys this copy doesn't know.
function differences(M, a, b, touched, meta) {
  const out = [];
  new Set(Object.keys(a).concat(Object.keys(b))).forEach((k) => {
    if (k === 'meta' && meta) return;
    if (k === 'nodes' || k === 'reqs' || k === 'tags') {
      new Set(Object.keys(a[k] || {}).concat(Object.keys(b[k] || {}))).forEach((id) => {
        if (k === 'nodes' && touched.has(id)) return;
        if (M.stableStringify((a[k] || {})[id]) !== M.stableStringify((b[k] || {})[id])) out.push(k + '.' + id);
      });
    } else if (M.stableStringify(a[k]) !== M.stableStringify(b[k])) out.push(k);
  });
  return out;
}

// A plan for ops on an existing project, or (create) a new one.
async function planWrite(ctx, cmd, target, ops, fields) {
  const { M, P, C } = ctx.eng, gh = github(ctx);
  const user = await userName(ctx);
  const needDesigns = ops.some((o) => o.op === 'link' || o.op === 'claim');
  const linkTools = ops.some((o) => o.op === 'claim') ? LINKABLE : LINKABLE.filter((t) => ops.some((o) => o.op === 'link' && o.tool === t));
  const claiming = ops.some((o) => o.op === 'claim');
  const index = !needDesigns ? { entries: {}, errors: [] } : claiming ? await designIndex(ctx, linkTools)
    : await designsByRef(ctx, ops.filter((o) => o.op === 'link' && LINKABLE.indexOf(o.tool) >= 0));
  if (needDesigns && index.errors.length) {
    const bad = index.errors.filter((e) => ops.some((o) => (o.op === 'link' && o.tool === e.tool) || (o.op === 'claim' && LINKABLE.indexOf(e.tool) >= 0)));
    if (bad.length) throw new CliError('Couldn’t read every review to link: ' + bad.map((e) => e.repo + ': ' + e.message).join('; ') + '. Nothing was written.', 1);
  }
  // The code covers what a link takes from each review (its name, number, kind, and the Part it was
  // started from), not the whole file: Scribe edits to a review mustn't make a link's code stale.
  const linked = ops.filter((o) => o.op === 'link').map((o) => {
    const d = index.entries[o.tool + ':' + o.id];
    return o.tool + ':' + o.id + '=' + (d ? JSON.stringify([d.name, d.number, P.isAssemblyDesign(d), !!d.archived, (d.summary && d.summary.plPart) || null]) : '');
  });
  const g = await gather(ctx);
  const opsKey = JSON.stringify({ cmd, target: target || '', fields: fields || null, ops });

  if (cmd === 'create') {
    if (!g.fte) throw new CliError('Only an FTE’s token can make a PL project: this one can’t open ' + g.dataRepo + '.', 2);
    const name = norm(fields.name);
    if (!name) throw new CliError('`create <name>`: the product needs a name.', 2);
    if (name.length > 120) throw new CliError('The product name is longer than 120 characters.', 2);
    const dup = g.projects.find((r) => norm(r.doc.meta.name).toLowerCase() === name.toLowerCase() && !r.doc.meta.deleted);
    if (dup) throw new CliError('There is already a PL project called ' + dup.doc.meta.name + ' (' + dup.doc.id + '). Add to it with `link` and `add-assembly`, or choose another name.', 2);
    const phases = C.phases || [];
    let phase = phases[0] || '';
    if (fields.phase) {
      phase = phases.find((p) => p.toLowerCase() === String(fields.phase).toLowerCase());
      if (!phase) throw new CliError('“' + fields.phase + '” isn’t a build phase. Use one of: ' + phases.join(', ') + '.', 2);
    }
    const seed = codeOf([cmd, opsKey, g.dataRepo, g.dataSnap.head, linked.join(','), user]);
    const newId = idMaker(seed);
    const doc = P.newProject({ name, client: norm(fields.client), clientProject: norm(fields['client-project']), number: norm(fields.number), phase, description: norm(fields.description) }, user);
    doc.id = newId(C.ids.project || 'pl');
    // A slug no other project has, as the browser's New project does.
    const slugs = new Set(g.projects.map((r) => r.doc.slug));
    let slug = doc.slug, k = 2;
    while (slugs.has(slug)) slug = doc.slug + '-' + k++;
    doc.slug = slug;
    if (g.dataSnap.entries.some((e) => e.path === 'projects/' + doc.id + '.json')) throw new CliError('projects/' + doc.id + '.json is already in ' + g.dataRepo + '. Nothing was written.', 1);
    // The product's top assembly, as Add all makes it, then the assemblies and Parts asked for.
    const top = P.newNode(doc, { id: newId(C.ids.node || 'n'), kind: 'assembly', name, number: doc.meta.number, parent: '' }, user);
    doc.nodes[top.id] = top;
    const res = applyOps(ctx, doc, ops, user, newId, index, g.projects.map((x) => x.doc));
    res.changes.assemblies.unshift({ id: top.id, name, in: 'the top level (the product)' });
    const text = M.stableStringify(doc);
    if (M.stableStringify(JSON.parse(text)) !== text) throw new CliError('The new project doesn’t round-trip. Nothing was written.', 1);
    return { cmd, user, doc, text, repo: g.dataRepo, path: 'projects/' + doc.id + '.json', store: gh.store(g.dataRepo), snap: g.dataSnap, remoteSha: null,
      changes: res.changes, created: true, code: seed.slice(0, 10) };
  }

  const r = pickProject(g.projects, target);
  if (r.doc.meta.deleted) throw new CliError(r.doc.meta.name + ' is deleted.', 2);
  const remote = JSON.parse(r.text);
  if (M.stableStringify(remote) !== r.text) throw new CliError(r.path + ' in ' + r.repo + ' wasn’t written by Signoff, so it isn’t changed.', 2);
  const seed = codeOf([cmd, opsKey, r.repo, r.path, r.sha, linked.join(','), user]);
  const local = clone(remote);
  const res = applyOps(ctx, local, ops, user, idMaker(seed), index, g.projects.map((x) => x.doc));
  // The browser's merge (pl.js merge: newer record wins), then the proof: apart from the nodes this
  // writes, the file must stay exactly as it is on GitHub.
  const merged = P.merge(local, remote);
  const text = M.stableStringify(merged);
  const extra = differences(M, remote, merged, res.touched, res.meta);
  // The details: only the fields `set` edits, and the stamp, may differ.
  if (res.meta) {
    const may = new Set(res.changes.meta.map((c) => c.field).concat(['updatedAt', 'updatedBy']));
    new Set(Object.keys(remote.meta).concat(Object.keys(merged.meta))).forEach((k) => {
      if (!may.has(k) && M.stableStringify(remote.meta[k]) !== M.stableStringify(merged.meta[k])) extra.push('meta.' + k);
    });
    if (M.stableStringify(merged.meta) !== M.stableStringify(local.meta)) extra.push('meta (GitHub’s is newer)');
  }
  if (extra.length) throw new CliError('Writing would change more than this (' + extra.slice(0, 10).join(', ') + '). Nothing was written. The project may hold something this copy of PL doesn’t know: update the tool.', 1);
  const lost = [...res.touched].filter((id) => M.stableStringify(merged.nodes[id]) !== M.stableStringify(local.nodes[id]));
  if (lost.length) throw new CliError('GitHub has a newer edit of ' + lost.join(', ') + ' than this one. Nothing was written. Run the dry run again.', 2);
  const store = gh.store(r.repo), snap = await store.snapshot();
  const entry = snap.entries.find((e) => e.type === 'blob' && e.path === r.path);
  if (!entry || entry.sha !== r.sha) throw new CliError(r.doc.meta.name + ' changed on GitHub while planning. Nothing was written. Run the dry run again.', 2);
  return { cmd, user, doc: merged, text, repo: r.repo, path: r.path, store, snap, remoteSha: r.sha, changes: res.changes, created: false, code: seed.slice(0, 10), before: remote };
}

function planLines(ctx, p, argv) {
  const c = p.changes, L = [], m = p.doc.meta;
  const what = p.created ? 'create the PL project ' + m.name + ' (' + p.doc.id + ')' : 'change the PL project ' + m.name + ' (' + p.doc.id + ')';
  L.push((ctx.opts.confirm ? 'Writing: ' : 'Dry run: ') + what + ' in ' + p.repo + ' (' + p.path + '), stamped ' + p.user);
  if (p.created) {
    L.push('  Client: ' + (m.client || '–') + '; number: ' + (m.number || '–') + '; phase: ' + (m.phase || '–'));
    L.push('  Client project: ' + (m.clientProject || m.name) + (m.clientProject ? '' : ' (the product name)') + '. PL offers the EE, ME, and FW reviews tagged with it.');
    if (m.description) L.push('  Description: ' + m.description);
  }
  if (c.assemblies.length) L.push('  Assemblies added (' + c.assemblies.length + '): ' + c.assemblies.map((a) => a.name + ' (' + a.id + ') in ' + a.in).join('; '));
  if (c.parts.length) L.push('  Parts linked (' + c.parts.length + '): ' + c.parts.map((x) => (x.kind === 'assembly' ? 'assembly ' : '') + x.name + (x.number ? ' [' + x.number + ']' : '') + ' → ' + x.ref +
    (x.project ? ' (project ' + x.project + ')' : '') + (x.archived ? ' (archived)' : '') + ' (' + x.id + ') in ' + x.in).join('; '));
  if (c.meta.length) L.push('  Project details changed (' + c.meta.length + '): ' + c.meta.map((x) => x.key + ' “' + x.from + '” → “' + x.to + '”').join('; '));
  if (c.claimed.length) L.push('  Waiting Parts linked to the review started from them (' + c.claimed.length + '): ' + c.claimed.map((x) => x.name + ' (' + x.id + ') → ' + x.ref + (x.review !== x.name ? ' (' + x.review + ')' : '')).join('; '));
  if (c.moved.length) L.push('  Moved (' + c.moved.length + '): ' + c.moved.map((x) => x.name + ' (' + x.id + ') from ' + x.from + ' to ' + x.to).join('; '));
  if (c.renamed.length) L.push('  Renamed (' + c.renamed.length + '): ' + c.renamed.map((x) => x.kind + ' “' + x.from + '” → “' + x.to + '” (' + x.id + ')').join('; '));
  L.push(p.created ? '  Nothing else in ' + p.repo + ' changes: this is one new file.' : '  Everything else in the file stays exactly as it is on GitHub.');
  if (!ctx.opts.confirm) {
    L.push('Nothing was written. To write exactly this, run:');
    const args = argv.filter((a) => a !== '--dry-run' && a !== '--json').map((a) => '"' + String(a).replace(/"/g, '\\"') + '"');
    L.push('  "' + slash(ctx.io.nodePath || process.execPath) + '" "' + slash(__filename) + '" ' + args.join(' ') + ' --confirm ' + p.code);
  }
  return L;
}

function commitMessage(ctx, p) {
  const c = p.changes, parts = [];
  if (p.created) parts.push('created');
  if (c.assemblies.length) parts.push(plural(c.assemblies.length, 'assembly', 'assemblies') + ' added');
  if (c.parts.length) parts.push(plural(c.parts.length, 'Part') + ' linked');
  if (c.renamed.length) parts.push(plural(c.renamed.length, 'node') + ' renamed');
  if (c.moved.length) parts.push(plural(c.moved.length, 'node') + ' moved');
  if (c.claimed.length) parts.push(plural(c.claimed.length, 'waiting Part') + ' linked');
  if (c.meta.length) parts.push(joinAnd(c.meta.map((x) => x.key)) + ' changed');
  return ctx.eng.C.product + ' (command line): ' + p.doc.meta.name + ': ' + joinAnd(parts) + '\n\nWritten by ' + p.user + ' with tools/signoff_pl.js.';
}

async function runWrite(ctx, argv, cmd, target, ops, fields, shownArgv) {
  if (!ctx.opts['dry-run'] && !ctx.opts.confirm) throw new CliError('Run it with --dry-run first: that shows the change and gives the code that --confirm <code> needs.', 2);
  const p = await planWrite(ctx, cmd, target, ops, fields);
  const summary = { project: p.doc.id, name: p.doc.meta.name, repo: p.repo, path: p.path, created: p.created, changes: p.changes };
  if (ctx.opts['dry-run']) {
    if (ctx.opts.json) return out(ctx, Object.assign({ written: false, code: p.code }, summary));
    return out(ctx, planLines(ctx, p, shownArgv || argv).join('\n'));
  }
  if (String(ctx.opts.confirm) !== p.code) {
    throw new CliError('That code is for another change: the command, the project on GitHub, or a review it links changed since that dry run. Nothing was written. Run the dry run again.', 2);
  }
  // One commit with force: false. If someone pushed first, try again on top of theirs, but only
  // while this file is still the one the plan read (or, for a new project, still absent).
  let snap = p.snap, commit = null;
  for (let attempt = 1; !commit; attempt++) {
    try {
      commit = await p.store.commit(snap, [{ path: p.path, text: p.text, label: p.doc.meta.name }], commitMessage(ctx, p));
    } catch (err) {
      if (!(err.status === 422 || err.status === 409) || attempt >= 4) throw err;
      snap = await p.store.snapshot();
      const e = snap.entries.find((x) => x.type === 'blob' && x.path === p.path);
      if (p.created ? !!e : (!e || e.sha !== p.remoteSha)) throw new CliError('The project changed on GitHub while writing. Nothing was written. Run the dry run again.', 2);
    }
  }
  const after = await p.store.snapshot();
  const e = after.entries.find((x) => x.type === 'blob' && x.path === p.path);
  const back = e ? await p.store.blob(e.sha) : null;
  if (back !== p.text) throw new CliError('Written (' + (commit.html_url || commit.sha) + '), but reading it back gave something else. Check the project in the browser before going on.', 1);
  const link = String(ctx.eng.C.hostedBase || '').replace(/\/$/, '') + '/' + ctx.eng.C.repos.toolRepo + '/index.html';
  if (ctx.opts.json) return out(ctx, Object.assign({ written: true, commit: commit.sha, url: commit.html_url || '', link }, summary));
  out(ctx, planLines(ctx, p, []).concat([
    'Written: ' + (commit.html_url || commit.sha) + ' (read back: it matches)',
    'In the browser: ' + link + ' (Sync to see it)'
  ]).join('\n'));
}

// tool:id or tool:id@assembly
function parseLink(s, into) {
  const m = /^([a-z]+):([^@\s]+)(?:@(.+))?$/i.exec(String(s).trim());
  if (!m) throw new CliError('“' + s + '” isn’t a review: write tool:id, as in ee:p1a2b3, or tool:id@Assembly.', 2);
  return { op: 'link', tool: m[1].toLowerCase(), id: m[2], into: m[3] != null ? m[3] : into };
}

// ── Commands ───────────────────────────────────────────────
async function cmdWhoami(ctx) {
  const gh = github(ctx), C = ctx.eng.C, u = await gh.account.user();
  let data = true;
  try { await gh.store(C.repos.owner + '/' + C.repos.dataRepo).snapshot(); } catch (err) { if (denied(err)) data = false; else throw err; }
  const info = { login: u.login, name: ctx.config.name || u.name || u.login, tool: C.product, dataRepo: C.repos.owner + '/' + C.repos.dataRepo, dataAccess: data, tokenFrom: gh.tokenSource };
  if (ctx.opts.json) return out(ctx, info);
  out(ctx, ['GitHub login: ' + info.login, 'Edits will be stamped: ' + info.name, 'Tool: ' + info.tool,
    'Data repo ' + info.dataRepo + ': ' + (data ? 'yes (FTE)' : 'no (only shared PL projects)'), 'Token from: ' + info.tokenFrom].join('\n'));
}

function projectRow(P, r) {
  const live = P.liveNodes(r.doc), m = r.doc.meta;
  return { id: r.doc.id, slug: r.doc.slug || '', name: m.name || '', clientProject: m.clientProject || m.name || '', phase: m.phase || '', archived: !!m.archived,
    assemblies: live.filter((n) => n.kind === 'assembly').length, parts: live.filter((n) => n.kind === 'part').length,
    linked: live.filter((n) => P.refKey(n.ref)).map((n) => P.refKey(n.ref)), repo: r.repo };
}

async function cmdList(ctx) {
  const { P, C } = ctx.eng, g = await gather(ctx);
  const rows = g.projects.filter((r) => !r.doc.meta.deleted && (ctx.opts.all || !r.doc.meta.archived)).map((r) => projectRow(P, r))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (ctx.opts.json) return out(ctx, { fte: g.fte, projects: rows, errors: g.errors });
  const L = [C.product + ': ' + plural(rows.length, 'project') + (g.fte ? '' : ' shared with you')];
  const cols = [['id', 'id'], ['name', 'name'], ['clientProject', 'client project'], ['phase', 'phase'], ['assemblies', 'assemblies'], ['parts', 'Parts']];
  const width = cols.map(([k, label]) => Math.max(label.length, ...rows.map((r) => String(r[k]).length)));
  L.push(cols.map(([, label], i) => label.padEnd(width[i])).join('  ').trimEnd());
  rows.forEach((r) => L.push(cols.map(([k], i) => String(r[k]).padEnd(width[i])).join('  ').trimEnd() + (r.archived ? '  (archived)' : '')));
  g.errors.forEach((e) => L.push('! ' + e.repo + ': ' + e.message));
  out(ctx, L.join('\n'));
}

async function cmdShow(ctx, args) {
  if (!args[0]) throw new CliError('Which project? `show <id, slug, or name>`', 2);
  const { P } = ctx.eng, g = await gather(ctx), r = pickProject(g.projects, args[0]), t = P.tree(r.doc);
  const rows = P.flatten(t).map((id) => {
    const n = t.nodes[id], tl = P.toolById(n.source);
    return { id, depth: t.depth[id], kind: n.kind, name: n.name || '', number: n.number || '', source: n.source || '', ref: P.refKey(n.ref), qty: n.qty, flag: t.flags[id] || '',
      waiting: n.kind === 'part' && !!tl && !P.refKey(n.ref) };
  });
  if (ctx.opts.json) return out(ctx, { project: projectRow(P, r), meta: r.doc.meta, nodes: rows });
  const m = r.doc.meta, L = [m.name + ' (' + r.doc.id + ')', '  ' + [m.client, m.number, m.phase, 'client project ' + (m.clientProject || m.name)].filter(Boolean).join(' · '), '  In ' + r.repo, ''];
  if (!rows.length) L.push('  No assemblies or Parts yet.');
  rows.forEach((x) => L.push('  ' + '  '.repeat(x.depth) + (x.kind === 'assembly' ? '▸ ' : '- ') + x.name + (x.number ? ' [' + x.number + ']' : '') +
    (x.ref ? '  → ' + x.ref : x.waiting ? '  (waiting ' + x.source + ' Part: links itself to the review started from it)' : x.source ? '  (' + x.source + ')' : '') + (x.qty > 1 ? '  ×' + x.qty : '') + '  ' + x.id + (x.flag ? '  (' + x.flag + ')' : '')));
  out(ctx, L.join('\n'));
}

async function cmdDesigns(ctx) {
  const tool = ctx.opts.tool ? String(ctx.opts.tool).toLowerCase() : '';
  const { P } = ctx.eng, ix = await designIndex(ctx, tool ? [tool] : LINKABLE), g = await gather(ctx);
  const want = ctx.opts.project ? String(ctx.opts.project).toLowerCase() : '';
  if (tool && LINKABLE.indexOf(tool) < 0) throw new CliError('--tool is one of ' + LINKABLE.join(', ') + '.', 2);
  const usedIn = {}, docs = g.projects.map((r) => r.doc);
  // The project whose waiting Part this review was started from, while that Part waits.
  const waitingIn = (d) => {
    const pp = d.summary && d.summary.plPart;
    if (!P.claimedElsewhere(d.summary, docs, d.tool)) return '';
    const p = docs.find((x) => x.id === pp.project);
    return p.meta.name + ' (' + p.id + ', node ' + pp.node + ')';
  };
  g.projects.forEach((r) => P.liveNodes(r.doc).forEach((n) => { const k = P.refKey(n.ref); if (k) (usedIn[k] = usedIn[k] || []).push(r.doc.meta.name); }));
  const rows = Object.keys(ix.entries).map((k) => ix.entries[k]).filter((d) => LINKABLE.indexOf(d.tool) >= 0 && (!tool || d.tool === tool))
    .map((d) => ({ ref: d.tool + ':' + d.id, tool: d.tool, id: d.id, name: d.name || '', project: (d.summary && d.summary.project) || '', number: d.number || '', stage: d.stage || '',
      kind: P.isAssemblyDesign(d) ? 'assembly' : 'part', archived: !!d.archived, linkedIn: usedIn[d.tool + ':' + d.id] || [], waitingIn: waitingIn(d) }))
    .filter((d) => (ctx.opts.all || !d.archived) && (!want || d.project.toLowerCase().includes(want)))
    .sort((a, b) => a.project.localeCompare(b.project) || a.tool.localeCompare(b.tool) || a.name.localeCompare(b.name));
  if (ctx.opts.json) return out(ctx, { designs: rows, errors: ix.errors });
  const L = [plural(rows.length, 'review') + ' a Part can link'];
  const cols = [['ref', 'tool:id'], ['name', 'name'], ['project', 'project'], ['number', 'number'], ['stage', 'stage']];
  const width = cols.map(([k, label]) => Math.max(label.length, ...rows.map((r) => String(r[k]).length)));
  L.push(cols.map(([, label], i) => label.padEnd(width[i])).join('  ').trimEnd() + '  linked in');
  rows.forEach((r) => L.push(cols.map(([k], i) => String(r[k]).padEnd(width[i])).join('  ') + '  ' + (r.linkedIn.join(', ') || (r.waitingIn ? 'waiting in ' + r.waitingIn : '–')) + (r.archived ? '  (archived)' : '')));
  ix.errors.forEach((e) => L.push('! ' + e.repo + ': ' + e.message));
  out(ctx, L.join('\n'));
}

async function cmdCreate(ctx, args) {
  if (args.length !== 1) throw new CliError('`create <name>`: one name (quote it if it has spaces).', 2);
  const fields = { name: args[0] };
  ['client', 'number', 'client-project', 'phase', 'description'].forEach((k) => { if (ctx.opts[k] != null) fields[k] = ctx.opts[k]; });
  const ops = (ctx.opts.assembly || []).map((a) => ({ op: 'assembly', name: a, into: '' }))
    .concat((ctx.opts.link || []).map((l) => parseLink(l, '')));
  return runWrite(ctx, ctx.argv, 'create', '', ops, fields);
}

async function cmdAddAssembly(ctx, args) {
  if (args.length !== 2) throw new CliError('`add-assembly <project> <name> [--into <assembly>]`', 2);
  return runWrite(ctx, ctx.argv, 'add-assembly', args[0], [{ op: 'assembly', name: args[1], into: ctx.opts.into || '' }]);
}

async function cmdLink(ctx, args) {
  if (args.length < 2) throw new CliError('`link <project> <tool:id>... [--into <assembly>]`', 2);
  return runWrite(ctx, ctx.argv, 'link', args[0], args.slice(1).map((s) => parseLink(s, ctx.opts.into || '')));
}

async function cmdRename(ctx, args) {
  if (args.length !== 3) throw new CliError('`rename <project> <node id or name> <new name>`', 2);
  return runWrite(ctx, ctx.argv, 'rename', args[0], [{ op: 'rename', node: args[1], name: args[2] }]);
}

async function cmdMove(ctx, args) {
  if (args.length < 2 || !ctx.opts.into) throw new CliError('`move <project> <node>... --into <assembly>` (`--into /` for the top level)', 2);
  return runWrite(ctx, ctx.argv, 'move', args[0], args.slice(1).map((n) => ({ op: 'move', node: n, into: ctx.opts.into })));
}

// apply <project> <steps.json>: several edits as one write, so one dry run to approve. The file is a
// JSON array of steps, done in order: { "op": "assembly", "name", "into"?, "number"? }, { "op": "move",
// "node", "into" }, { "op": "rename", "node", "name" }, { "op": "link", "ref": "ee:<id>", "into"? },
// { "op": "claim" }, { "op": "set", "field", "value" }. A step can name an assembly an earlier one made.
async function cmdApply(ctx, args) {
  if (args.length !== 2) throw new CliError('`apply <project> <steps.json>`', 2);
  let steps;
  try { steps = JSON.parse(fs.readFileSync(path.resolve(ctx.io.cwd, args[1]), 'utf8')); } catch (e) { throw new CliError('Can’t read ' + args[1] + ': ' + e.message, 2); }
  if (!Array.isArray(steps) || !steps.length) throw new CliError(args[1] + ' must be a JSON array of steps.', 2);
  const str = (v) => v == null ? '' : String(v);
  const ops = steps.map((x, i) => {
    const o = x && typeof x === 'object' ? x : {};
    if (o.op === 'assembly') return { op: 'assembly', name: str(o.name), into: str(o.into), number: str(o.number) };
    if (o.op === 'move') return { op: 'move', node: str(o.node), into: str(o.into) };
    if (o.op === 'rename') return { op: 'rename', node: str(o.node), name: str(o.name) };
    if (o.op === 'link') return parseLink(str(o.ref), str(o.into));
    if (o.op === 'claim') return { op: 'claim' };
    if (o.op === 'set') return { op: 'meta', key: str(o.field).toLowerCase(), value: str(o.value) };
    throw new CliError('Step ' + (i + 1) + ' in ' + args[1] + ': “op” is one of assembly, move, rename, link, claim, or set.', 2);
  });
  // The code covers the steps themselves, not the file's name.
  return runWrite(ctx, ['apply', args[0], JSON.stringify(ops)], 'apply', args[0], ops, null, ctx.argv);
}

async function cmdClaim(ctx, args) {
  if (args.length !== 1) throw new CliError('`claim <project>`', 2);
  return runWrite(ctx, ctx.argv, 'claim', args[0], [{ op: 'claim' }]);
}

// set <project> <field> <value> [<field> <value>]... [--claim]: one write, so one dry run to approve.
async function cmdSet(ctx, args) {
  if (args.length < 3 || args.length % 2 !== 1) throw new CliError('`set <project> <' + PL_META.map((x) => x[0]).join('|') + '> <value> [<field> <value>]... [--claim]` (quote a value with spaces)', 2);
  const ops = [];
  for (let i = 1; i < args.length; i += 2) ops.push({ op: 'meta', key: String(args[i]).toLowerCase(), value: args[i + 1] });
  if (new Set(ops.map((o) => o.key)).size !== ops.length) throw new CliError('Each field once.', 2);
  if (ctx.opts.claim) ops.push({ op: 'claim' });
  return runWrite(ctx, ctx.argv, 'set', args[0], ops);
}

function skillText(ctx) {
  const run = '"' + slash(ctx.io.nodePath || process.execPath) + '" "' + slash(__filename) + '"';
  return [
    '# Signoff PL from the terminal',
    '',
    'A Signoff PL project is a whole product: a tree of assemblies whose Parts link to Signoff EE, ME, and FW reviews. Use this command line, never the GitHub API, to read or change one:',
    '',
    '`' + run + ' <command>`',
    '',
    '| Command | Does |',
    '| --- | --- |',
    '| `whoami` | The GitHub login, and whether the token opens PL\'s data repo (FTEs) |',
    '| `list [--all]` | PL projects: id, name, client project, phase, and counts |',
    '| `show <project>` | One project\'s tree, with each node\'s id and the review it links |',
    '| `designs [--tool ee] [--project P]` | The EE, ME, and FW reviews a Part can link, as `tool:id`, and where each is linked |',
    '| `create <name> [--client C] [--number N] [--client-project P] [--phase EVT] [--description D] [--assembly A]... [--link ee:<id>[@A]]...` | A new project: a top assembly named for the product, the assemblies asked for inside it, and Parts linked to reviews |',
    '| `add-assembly <project> <name> [--into <assembly>]` | An assembly, inside the top one unless `--into` says where |',
    '| `link <project> <tool:id[@assembly]>... [--into <assembly>]` | Parts linked to existing reviews, named and numbered from them |',
    '| `move <project> <node>... --into <assembly>` | Moves assemblies or Parts into an assembly (`--into /` for the top level) |',
    '| `apply <project> <steps.json>` | Several edits as one write and one dry run: a JSON array of steps (`assembly`, `move`, `rename`, `link`, `claim`, `set`; see docs/cli.md). Use it to restructure a product in one approval |',
    '| `claim <project>` | Links each waiting (planned) Part to the review that was started from it, as the browser does at each sync |',
    '| `rename <project> <node> <new name>` | Renames an assembly or Part (by node id, or its current name) |',
    '| `set <project> <name\\|client\\|number\\|client-project\\|phase\\|description> <value> [<field> <value>]... [--claim]` | Edits the project\'s details; `--claim` also links its waiting Parts, in the same write |',
    '',
    'Every command that writes runs twice: first with `--dry-run`, which shows exactly what it would write and prints the confirm command, then, **only after the user approves that dry run**, the printed command with `--confirm <code>`. Any change in between (the project on GitHub, a linked review, the command) makes the code stale: dry-run again and show the user again. If a command refuses, report what it said; never work around it. Never read, print, or pass the token.',
    '',
    'A review started in EE, ME, or FW from a PL project\'s waiting Part belongs to that Part: `link` fills the Part in, and refuses to link it into another project. `show` marks waiting Parts, and `designs` says where each review waits.',
    '',
    'A project\'s *client project* is the `project` field of its EE, ME, and FW reviews (`node tools/signoff.js set project …` changes a review\'s). PL offers the reviews tagged with it in its tray.',
    ''
  ].join('\n');
}
async function cmdSkill(ctx) { ctx.io.out(skillText(ctx)); }

// ── Main ───────────────────────────────────────────────────
function out(ctx, v) { ctx.io.out((typeof v === 'string' ? v : JSON.stringify(v, null, 2)) + '\n'); }

const VALUE_OPTS = ['config', 'token-file', 'assets', 'confirm', 'tool', 'project', 'into', 'client', 'number', 'client-project', 'phase', 'description'];
const LIST_OPTS = ['assembly', 'link'];
function parseArgs(argv) {
  const args = [], opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') { opts.help = true; continue; }
    if (!a.startsWith('--')) { args.push(a); continue; }
    const eq = a.indexOf('='), name = a.slice(2, eq > 0 ? eq : undefined);
    if (VALUE_OPTS.indexOf(name) >= 0 || LIST_OPTS.indexOf(name) >= 0) {
      const v = eq > 0 ? a.slice(eq + 1) : argv[++i];
      if (v === undefined) throw new CliError('--' + name + ' needs a value', 2);
      if (LIST_OPTS.indexOf(name) >= 0) (opts[name] = opts[name] || []).push(v);
      else opts[name] = v;
    } else opts[name] = true;
  }
  return { cmd: args.shift(), args, opts };
}

const COMMANDS = { whoami: cmdWhoami, list: cmdList, show: cmdShow, designs: cmdDesigns, create: cmdCreate, 'add-assembly': cmdAddAssembly, move: cmdMove, apply: cmdApply, link: cmdLink, claim: cmdClaim, rename: cmdRename, set: cmdSet, skill: cmdSkill };

// io: { env, cwd, home, out(text), err(text), fetch, gh: false to skip `gh auth token` } (tests pass their own).
async function run(argv, io) {
  io = Object.assign({ env: process.env, cwd: process.cwd(), home: os.homedir(), out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s), fetch: null }, io || {});
  try {
    const { cmd, args, opts } = parseArgs(argv);
    if (!cmd || opts.help || cmd === 'help') { io.out(USAGE); return 0; }
    const fn = COMMANDS[cmd];
    if (!fn) throw new CliError('Unknown command “' + cmd + '”.\n\n' + USAGE, 2);
    const eng = loadEngine(opts.assets || io.env.SIGNOFF_PL_ASSETS);
    const ctx = { eng, io, opts, argv, config: readConfig(io, opts) };
    await fn(ctx, args);
    return 0;
  } catch (err) {
    io.err('signoff_pl: ' + (err instanceof CliError ? err.message : (err && err.status ? 'GitHub: ' + err.message + ' (HTTP ' + err.status + ')' : (err && err.stack) || String(err))) + '\n');
    return err instanceof CliError ? err.code : 1;
  }
}

module.exports = { run, loadEngine, parseArgs, findToken, politeFetch, PL_ROOT };

if (require.main === module) run(process.argv.slice(2)).then((code) => { process.exitCode = code; });
