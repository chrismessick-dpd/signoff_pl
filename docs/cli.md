# Signoff PL from the command line

`tools/signoff_pl.js` does Signoff PL's project admin from a terminal, so people (and assistants such
as Claude) can do it without the browser. It is the PL counterpart of Signoff EE's `tools/signoff.js`
(`../ee_design_review/docs/cli.md`), built the same way. Node 20 or later; no packages.

It runs PL's own code: `assets/config.js`, the vendored engine (`assets/vendor/model.js`,
`assets/vendor/github.js`), `assets/pl.js`, and `assets/reader.js`. A project it writes is exactly what
the browser's sync would write. Like the rest of PL it loads nothing from sibling folders.

## Commands

| Command | Does |
| --- | --- |
| `whoami` | The GitHub login, the name writes are stamped with, whether the token opens `signoff_pl_data` (FTE), and where the token came from |
| `list [--all]` | PL projects: id, name, client project, phase, and counts of assemblies and Parts. Archived ones only with `--all` |
| `show <project>` | One project's tree: assemblies and Parts, each with its node id and the review it links. A waiting (planned) Part is marked |
| `designs [--tool ee\|me\|fw] [--project P]` | The EE, ME, and FW reviews a Part can link, as `tool:id`, and the PL projects each is linked in, or waits in |
| `create <name> [--client C] [--number N] [--client-project P] [--phase EVT] [--description D] [--assembly A]... [--link tool:id[@A]]...` | A new project in `signoff_pl_data`: a top assembly named for the product, then the assemblies asked for inside it, then Parts linked to reviews |
| `add-assembly <project> <name> [--into <assembly>]` | An assembly, inside the top one unless `--into` names another |
| `link <project> <tool:id[@assembly]>... [--into <assembly>]` | Parts linked to existing reviews |
| `claim <project>` | Links each waiting Part to the review started from it |
| `rename <project> <node> <new name>` | Renames an assembly or Part |
| `move <project> <node>... --into <assembly>` | Moves assemblies or Parts into an assembly, last among its children (`--into /` for the top level) |
| `apply <project> <steps.json>` | Several edits as one write, so one dry run to approve (below) |
| `set <project> <field> <value> [<field> <value>]... [--claim]` | Edits the project's details: `name`, `client`, `number`, `client-project`, `phase`, or `description`. `--claim` also does `claim` in the same write |
| `skill` | Prints a short guide for an assistant |

- `<project>` is a PL project's id, slug, or name, or enough of the name to be unique.
- `<node>` and `<assembly>` are a node id, or a name. Assemblies come first when a name is shared, and an
  ambiguous name is refused with the ids.
- Every command takes `--json`, `--config <file>`, and `--token-file <file>`.

## Writing: dry run, then confirm

Every command that writes runs twice. With `--dry-run` it plans the write, prints what would change,
and prints the exact command to confirm it. The same command with `--confirm <code>` plans it again and
commits only if the plan has the same code. Show the dry run to a person, and confirm only after they
approve it.

- **The code** covers:
  - the command and its arguments;
  - the file on GitHub, by blob sha (for `create`, the data repo's head);
  - what a link takes from each review it links: its name, number, kind, and the waiting Part it was
    started from. A Scribe or requirements edit to the review doesn't make the code stale;
  - the name writes are stamped with.

  If any of them changes, the confirm refuses and you dry-run again.
- **Ids.** New project and node ids are made from the code, in `M.uid`'s shape (prefix and lowercase
  letters and digits). So the confirm writes the very ids the dry run printed.
- **Where.** A project is written in its home: `signoff_pl_data`, or the `review-pl-<slug>` repo the
  roster's shared map puts it in. The roster is read, never written. `create` needs an FTE's token and
  writes to the data repo.
- **The merge and the proof.** The project is read fresh from GitHub, the edits are applied, and the
  result goes through PL's merge (`pl.js merge`). Then:
  - every top-level key must equal GitHub's, including keys this copy of PL doesn't know;
  - every node except the ones written must equal GitHub's, and so must every requirement and tag;
  - `meta` changes only with `set`, and then only the fields it edits plus `updatedAt` and `updatedBy`.
    The slug never changes;
  - a file that isn't `stableStringify` of itself wasn't written by Signoff, and is refused.

  `create` writes one new file and nothing else.
- **Commit and read-back.** One commit with `force: false`. If someone pushed first, it retries on top of
  their commit, up to four times, but only while this file is still the one planned (or, for `create`,
  still absent). Then it reads the file back and compares it byte for byte.
- **Node edits** are stamped (`model.stamp`). Unlike the browser's `touch`, they leave `meta`'s stamp
  alone, so a node edit can never undo a change to the details.

## Several edits at once: `apply`

`apply <project> <steps.json>` reads a JSON array of steps and does them in order, as one write with one
dry run and one code. Use it to restructure a product in a single approval. The code covers the steps
themselves, so an edit to the file after the dry run makes it stale.

| Step | Does |
| --- | --- |
| `{ "op": "assembly", "name": "Electronics", "into": "Smart Thermostat", "number": "…" }` | `add-assembly` |
| `{ "op": "move", "node": "<node id or name>", "into": "Electronics" }` | `move` |
| `{ "op": "rename", "node": "<node id or name>", "name": "New name" }` | `rename` |
| `{ "op": "link", "ref": "ee:<id>", "into": "Electronics" }` | `link` |
| `{ "op": "claim" }` | `claim` |
| `{ "op": "set", "field": "phase", "value": "DVT" }` | `set` |

Where a step names a place (`into`):
- left out or `""` means the product's top assembly, or the top level when there is none;
- `"/"` means the top level itself;
- anything else is an assembly's name or node id. It can be one an earlier step made.

A move goes last among its new siblings, as in the browser, and a node can't move inside itself.

## Linking reviews

- A Part is linked as the browser's `designPart` makes one:
  - its name and number come from the review;
  - an ME review of an assembly (`summary.kind` `assembly`) becomes an assembly node.

  Only EE, ME, and FW reviews can be linked here. Loom harnesses and purchased Parts are left to the
  browser.
- **Waiting Parts.** A review started in EE, ME, or FW from a PL project's waiting Part names that Part
  in `summary.plPart`, and the browser links it at its next sync (`claimAll`, `pl.js claimPlanned`). So:
  - linking such a review into its own project fills in the waiting Part, with no new node;
  - linking it into another project is refused, naming the project it waits in. Otherwise both
    products would link it after the next sync;
  - `claim` links every waiting Part at once.
- A review already linked in the project is refused.

## The token

The token comes from the same sources, in the same order, as `tools/signoff.js`:
1. `SIGNOFF_TOKEN`;
2. `--token-file`;
3. `signoff login` (`~/.signoff/auth.json`; run `node tools/signoff.js login` in EE, ME, or FW, which
   also renews it);
4. `tokenFile` in `~/.signoff/config.json`;
5. `ee_tools_token.txt` beside the tool folders;
6. `gh auth token`.

It is never printed. The config's `name` sets the name writes are stamped with; otherwise it's the
GitHub name.

## Tests

`node tools/signoff_pl_test.js` runs 26 tests against `tests/fake-hub.js` with made-up projects and
reviews. They cover:
- the token's order;
- `list`, `show`, and `designs`;
- `create` (the dry run, the same ids at confirm, read-back, a duplicate name, and a stale code);
- `link`, with an unknown key carried along and every other node unchanged, and what it refuses;
- waiting Parts and `claim`;
- `set`, field by field, and with `--claim`;
- `add-assembly`, `rename`, `move`, and `apply`;
- throttled, retried requests;
- a shared project written in its own repo;
- a race with another commit;
- a file Signoff didn't write;
- a contractor's token;
- that the token is never printed.

## First use (2026-12-19)

The suite's base board needed its PL project renamed and its two waiting Parts linked without the
browser. Chris's page couldn't sync then, and Claude doesn't type tokens. This command line was built for
that, alongside `meta.json` and `set` in EE's, ME's, and FW's `tools/signoff.js`.
