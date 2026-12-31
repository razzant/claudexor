/**
 * How the scripted agy of the integration tests decides whether to open a file,
 * after the CLI's documentation (settings, permissions, sandbox and security
 * pages). It reads the settings agy was really started with, so a run opens only
 * what its rules allow.
 *
 * - A session file merges into the profile's settings key by key; a list it
 *   names replaces the profile's.
 * - The workspace roots (`--add-dir`) are open. Any other file needs an allow
 *   rule that names it or a folder above it. agy resolves symbolic links first;
 *   how it spells the rule is not documented, so only the resolved path counts
 *   here. On Windows it strips the drive letter and turns backslashes into
 *   slashes before it compares.
 * - A deny or ask rule comes before an allow rule, and a headless run cannot be
 *   asked, so either is a refusal.
 * - `scenario.organization` makes it a subscription an organization manages:
 *   "drops wildcards" leaves its wildcard allow rules without effect, "allows no
 *   outside read" every allow rule on a path outside the workspace.
 *
 * A turn opens its files side by side and its refusals have the shape recorded
 * on agy 1.6.4: one call ends in ERROR (none with `scenario.silent`), the refused
 * calls beside it are DONE without output, and the result lists the denied action.
 *
 * The snippet expects `fs`, `path`, `args`, `scenario` and `tool` in scope.
 */
export const AGY_FILE_ACCESS = String.raw`
const settingsAt = args.indexOf('--settings');
const session = settingsAt < 0 ? null : JSON.parse(fs.readFileSync(args[settingsAt + 1], 'utf8'));
const profilePath = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'settings.json');
const profile = fs.existsSync(profilePath) ? JSON.parse(fs.readFileSync(profilePath, 'utf8')) : {};
const effective = { ...profile, ...(session ?? {}), permissions: { ...(profile.permissions ?? {}), ...(session?.permissions ?? {}) } };
const norm = (p) => (process.platform === 'win32' ? p.replace(/^[A-Za-z]:/, '').replace(/\\/g, '/') : p);
const inside = (target, folder) => target === folder || target.startsWith(folder.replace(/\/$/, '') + '/');
const roots = args.flatMap((arg, i) => (arg === '--add-dir' ? [norm(fs.realpathSync.native(args[i + 1]))] : []));
const readable = (file) => {
  const target = norm(fs.realpathSync.native(file));
  const covered = (list) => (effective.permissions[list] ?? []).some((rule) => {
    const named = /^read_file\((.*)\)$/s.exec(rule)?.[1];
    if (named === undefined) return false;
    if (named.includes('*')) return named === '*' && !(list === 'allow' && scenario.organization);
    return inside(target, norm(named));
  });
  if (covered('deny') || covered('ask')) return false;
  if (roots.some((root) => inside(target, root))) return true;
  return scenario.organization !== 'allows no outside read' && covered('allow');
};
const refusedFiles = [];
let fileStep = 100;
// Opens the files side by side, as one turn of the model does: file -> its bytes, or null when refused.
function openFiles(files) {
  const calls = files.map((file) => ({ file, index: fileStep++ }));
  for (const { file, index } of calls) tool(index, 'ACTIVE', 'read_file', { Path: file });
  return new Map(calls.map(({ file, index }) => {
    const bytes = readable(file) ? fs.readFileSync(file) : null;
    if (bytes) tool(index, 'DONE', 'read_file', { Path: file }, { output: bytes.length + ' bytes' });
    else if (refusedFiles.push(file) > 1 || scenario.silent) tool(index, 'DONE', 'read_file', { Path: file });
    else tool(index, 'ERROR', 'read_file', { Path: file }, { error: { type: 'TOOL_ERROR', message: 'permission check failed for read_file "' + file + '": user denied permission for read_file(' + file + ')' } });
    return [file, bytes];
  }));
}
const deniedReads = () => (refusedFiles.length ? { denied_actions: [{ action: 'read_file', display_name: 'ReadFile' }] } : {});
`;
