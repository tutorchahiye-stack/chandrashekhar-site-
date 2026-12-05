/* Minimal Supabase REST client (no dependencies). Used by the Vercel admin API, the build and the seed script.
   Needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (the new sb_secret_... key or the legacy service_role key).
   Data lives in one table, site_content (key, value jsonb), and files in the public Storage bucket "media". */
const BUCKET = "media";

const secretKey = () => (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || "").trim();
const baseUrl = () => {
  let url = (process.env.SUPABASE_URL || "").trim().replace(/^['"]|['"]$/g, "").trim().replace(/\/+$/, "").replace(/\/(rest|storage)\/v1$/, "");
  if (url && !/^https?:\/\//i.test(url)) url = "https://" + url;
  return url;
};

export const configured = () => Boolean(baseUrl() && secretKey());

const authHeaders = (extra = {}) => {
  const key = secretKey();
  // New-style sb_secret_ keys are not JWTs and go in the apikey header only; legacy service_role keys are JWTs.
  return key.startsWith("sb_") ? { apikey: key, ...extra } : { apikey: key, Authorization: `Bearer ${key}`, ...extra };
};

async function call(method, route, { headers, body } = {}) {
  let response;
  try { response = await fetch(baseUrl() + route, { method, headers: authHeaders(headers), body, signal: AbortSignal.timeout(20000) }); }
  catch (error) { throw Object.assign(new Error(`Could not reach Supabase (${error.cause?.code || error.message}). Check that SUPABASE_URL is the Project URL, like https://abcdefgh.supabase.co`), { status: 502 }); }
  if (!response.ok) {
    let detail = "";
    try { const data = await response.json(); detail = data.message || data.error || ""; } catch { /* no body */ }
    throw Object.assign(new Error(`Supabase ${method} ${route.split("?")[0]} failed (${response.status}${detail ? ": " + detail : ""}).`), { status: 502 });
  }
  return response;
}

/* Blog posts: one private row per post, "article:<slug>" (drafts included), so a save reads and writes one post, not all of them.
   The "posts" row only marks that this layout is in use ({ perRow: true }); before that it held every post in one array. */
export const ARTICLE = "article:";
const byNewest = (a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || ""));

/* The editable content rows. Leaves out the private "admin" row (sign-in hash) and the public copies ("public", "post:<slug>").
   `posts` is the full list of posts, newest first. */
export async function getContent() {
  const rows = await (await call("GET", "/rest/v1/site_content?select=key,value&key=neq.admin&key=neq.public&key=not.like.post:*")).json();
  const content = {}, articles = [];
  for (const row of rows) row.key.startsWith(ARTICLE) ? articles.push(row.value) : (content[row.key] = row.value);
  if (articles.length || content.posts?.perRow) content.posts = articles.sort(byNewest);
  return content;
}

/* Post list for the admin without the article text, newest first (stays small however many posts there are). */
const SUMMARY = ["slug", "title", "category", "date", "excerpt", "cover", "status", "createdAt", "updatedAt"];
export async function listPosts() {
  const select = SUMMARY.map((f) => `${f}:value->>${f}`).join(",");
  const rows = await (await call("GET", `/rest/v1/site_content?select=${select}&key=like.${ARTICLE}*&order=value->>createdAt.desc`)).json();
  return rows.map((row) => Object.fromEntries(SUMMARY.map((f) => [f, row[f] ?? ""])));
}

export const getPost = (slug) => getOne(ARTICLE + slug);
export const savePost = (post) => setContent(ARTICLE + post.slug, post);
export const deletePost = (slug) => deleteKeys([ARTICLE + slug]);

/* Writes a whole list of posts as one row each (first = newest; createdAt is nudged by milliseconds where needed so the order holds)
   and marks the per-row layout as in use. Used by the seed and to move an old single "posts" row over. */
export async function savePosts(list) {
  let previous = Infinity;
  const entries = list.map((post) => {
    const own = Date.parse(post.createdAt || "");
    const time = Math.min(Number.isNaN(own) ? Date.now() : own, previous - 1);
    previous = time;
    const createdAt = new Date(time).toISOString();
    return [ARTICLE + post.slug, { status: "published", ...post, createdAt, updatedAt: post.updatedAt || createdAt }];
  });
  await setMany(entries);
  await setContent("posts", { perRow: true });
}

/* First use: moves posts kept in the old single "posts" row (or, on an empty database, the repository's posts) into one row each. */
export async function ensurePostRows(defaults) {
  const marker = await getOne("posts");
  if (marker?.perRow) return;
  await savePosts(Array.isArray(marker) ? marker : defaults);
}

export const supabaseUrl = () => baseUrl();

/* Keys that start with `prefix` (used to find stale "post:<slug>" rows). */
export async function listKeys(prefix) {
  const rows = await (await call("GET", `/rest/v1/site_content?select=key&key=like.${encodeURIComponent(prefix)}*`)).json();
  return rows.map((row) => row.key);
}

export async function deleteKeys(keys) {
  if (!keys.length) return;
  const list = keys.map((k) => `"${k.replace(/"/g, "")}"`).join(",");
  await call("DELETE", `/rest/v1/site_content?key=in.(${encodeURIComponent(list)})`);
}

/* Writes several rows in one request. */
export async function setMany(entries) {
  if (!entries.length) return;
  const now = new Date().toISOString();
  await call("POST", "/rest/v1/site_content?on_conflict=key", {
    headers: { "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify(entries.map(([key, value]) => ({ key, value, updated_at: now }))),
  });
}

export async function getOne(key) {
  const rows = await (await call("GET", `/rest/v1/site_content?select=value&key=eq.${encodeURIComponent(key)}`)).json();
  return rows[0]?.value ?? null;
}

export async function setContent(key, value) {
  await call("POST", "/rest/v1/site_content?on_conflict=key", {
    headers: { "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify([{ key, value, updated_at: new Date().toISOString() }]),
  });
}

const objectPath = (file) => file.split("/").map(encodeURIComponent).join("/");

export async function uploadMedia(file, bytes, contentType) {
  await call("POST", `/storage/v1/object/${BUCKET}/${objectPath(file)}`, { headers: { "Content-Type": contentType, "x-upsert": "true", "Cache-Control": "max-age=31536000" }, body: bytes });
  return publicUrl(file);
}

export async function deleteMedia(file) {
  try { await call("DELETE", `/storage/v1/object/${BUCKET}/${objectPath(file)}`); } catch { /* already gone */ }
}

export const publicUrl = (file) => `${baseUrl()}/storage/v1/object/public/${BUCKET}/${objectPath(file)}`;

/* Storage path of one of our own public image URLs ("" for anything else, such as an external link). */
export const mediaPath = (url) => {
  const prefix = publicUrl("");
  if (typeof url !== "string" || !url.startsWith(prefix)) return "";
  try { return decodeURIComponent(url.slice(prefix.length).split("?")[0]); } catch { return ""; }
};

/* Starts a new Vercel build so the public site picks up the change. */
export async function triggerDeploy() {
  const hook = (process.env.DEPLOY_HOOK_URL || "").trim();
  if (!hook) return "not-configured";
  try { const r = await fetch(hook, { method: "POST", signal: AbortSignal.timeout(10000) }); return r.ok ? "triggered" : "failed"; }
  catch { return "failed"; }
}
