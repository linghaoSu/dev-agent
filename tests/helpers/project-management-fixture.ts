// Runs against the full shell at desktop width. All names, paths and writes are synthetic.
export const managementFixture = String.raw`
const managementEntry = location.pathname === "/settings/project";
const scopeData = [
  { kind:"project", ref:"101", label:"example/studio/canvas-kit", bindingCount:2, accessLevel:40 },
  { kind:"project", ref:"102", label:"example/studio/demo", bindingCount:0, accessLevel:40 },
  { kind:"project", ref:"103", label:"example/studio/docs", bindingCount:1, accessLevel:40 },
  { kind:"project", ref:"104", label:"", bindingCount:0, accessLevel:30 },
  { kind:"group", ref:"example/studio", label:"example/studio", bindingCount:1 },
  { kind:"group", ref:"example/studio/design", label:"example/studio/design", bindingCount:0 },
];
const configs = { botUsername:"studio-bot", requiredEvents:["merge_requests_events", "note_events"],
  webhookUrl:"https://example.invalid/hooks/gitlab", sslVerification:true, oauthEnabled:true };
const repos = scopeData.slice(0,3).map(({ref,label}) => ({ id:Number(ref), pathWithNamespace:label,
  webUrl:"https://gitlab.example.invalid/" + label }));
let probes = 0;
let listings = 0;
let directoryPages = 0;
let disconnects = 0;
const configured = new Set([103]);
const writes = [];
function managementApi(url, options) {
  const path = url.pathname;
  if (path === "/api/credential-targets") {
    const kind = url.searchParams.get("kind");
    const query = url.searchParams.get("search") ?? "";
    if (kind === "project" && !query && ++directoryPages === 1) {
      return Response.json({ error:"Temporary failure" }, { status:503 });
    }
    return { targets:scopeData.filter(item => item.kind === kind && item.label.includes(query)), truncated:false };
  }
  if (path === "/api/credential-targets/bound") return { targets:scopeData.filter(item => item.bindingCount), degraded:false };
  if (path === "/api/project-stars/104" && options.method === "PUT") return {};
  if (path === "/api/gitlab/connect-config") return configs;
  if (path === "/api/gitlab/projects/connect-candidates") {
    listings++;
    return { ...configs, pattern:url.searchParams.get("pattern"), truncated:false, projects:repos };
  }
  if (path === "/api/gitlab/projects/connect-status") {
    probes++;
    return { projects:JSON.parse(options.body).projectIds.map(id => ({
      ...repos.find(repo => repo.id === id), botAccessLevel:configured.has(id) ? 30 : 0,
      status:configured.has(id) ? "configured" : id === 102 && probes === 1 ? "unknown" : "unconfigured",
      missing:configured.has(id) ? [] : ["bot_access","webhook"],
    })) };
  }
  if (path === "/api/gitlab/projects/disconnect") {
    disconnects++;
    return { results:[] };
  }
  if (path === "/api/gitlab/projects/connect") {
    writes.push(JSON.parse(options.body).projectIds);
    return { results:writes.at(-1).map(id => {
      const failed = id === 102 && writes.length === 1;
      if (!failed) configured.add(id);
      return { ...repos.find(repo => repo.id === id), status:failed ? "partial" : "ok", member:{ action:"added" },
        hook:failed ? { action:"failed",error:"未能更新 Webhook" } : { action:"created" }, audit:{ recorded:true } };
    }) };
  }
}
async function checkManagement() {
  const find = selector => document.querySelector(selector);
  const button = label => [...document.querySelectorAll(".project-management button")].find(el => el.textContent.trim() === label);
  const rowCount = () => document.querySelectorAll(".scope-results li").length;
  const type = (field, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(field,value);
    field.dispatchEvent(new Event("input",{bubbles:true}));
  };
  await waitFor(() => location.pathname === "/projects/manage" && button("重试") &&
    find("#repo-pattern"), "Legacy deep link did not resolve to a retryable scope directory");
  check(!location.search.includes("untrusted") && !find('.workspace a[href^="/settings/project"]'),"Old settings target retained");
  const search = find(".scope-tools input[type=search]");
  type(search, "demo");
  await waitFor(() => rowCount() === 1 && !button("重试"),"Initial list failure hid successful keyword results");
  type(search, "");
  await waitFor(() => button("重试"), "Clearing keyword lost first-page retry");
  button("重试").click();
  await waitFor(() => rowCount() === 4 && find(".project-star:enabled"),"First page did not recover");
  const fallback = find('[aria-label="星标项目 项目 #104"]');
  fallback.click();
  await waitFor(() => fallback.getAttribute("aria-pressed") === "true", "Unknown path lost numeric star control");
  await capture("directory-dark");
  document.querySelector('button[aria-label="切换到浅色主题"]').click();
  await waitFor(() => document.documentElement.dataset.theme === "light","Directory light mode");
  await capture("directory-light");
  type(search, "104");
  await waitFor(() => rowCount() === 1 && find('[aria-label="项目设置 项目 #104"]'),"Could not find loaded project by number");
  type(search, "");
  await waitFor(() => rowCount() === 4,"Search reset did not restore the directory");
  const bound = find(".scope-tools input[type=checkbox]");
  bound.click();
  await waitFor(() => rowCount() === 2,"Bound filter must use authorized bindings");
  button("群组").click();
  await waitFor(() => rowCount() === 1 && find('[aria-label="群组设置 example/studio"]'),"Group filter lost bound scope");
  check(!find(".scope-results .project-star"),"Project star on group");
  await capture("directory-bound-light");
  button("接入项目").click();
  await waitFor(() => document.activeElement === find("#repo-pattern"),"Jump did not focus repository search");
  await waitFor(() => find('.scope-rail [aria-current="location"][aria-controls="project-connection"]'),"Directory rail lost the active section");
  check(!listings && !probes,"Inspection must not scan GitLab");
  type(find("#repo-pattern"),"example/studio/*");
  const configuredRow = () => find('.repo-table tr[data-status="configured"]');
  const expanded = () => find('.repo-fold-btn[aria-expanded="true"]') &&
    configuredRow()?.textContent.includes("example/studio/docs") &&
    configuredRow().querySelector(".repo-disconnect-btn:enabled")?.getClientRects().length;
  await waitFor(() => find(".repo-table tr.is-unknown .repo-conn-retry") && expanded(),"Missing failure or configured row");
  find(".repo-fold-btn").click();
  await waitFor(() => find('.repo-fold-btn[aria-expanded="false"]') && !configuredRow(),"Configured row did not collapse");
  find(".repo-fold-btn").click();
  await waitFor(expanded,"Could not inspect configured row");
  find("#project-connection").scrollIntoView();
  await capture("directory-connect-light");
  find(".repo-table tr.is-unknown .repo-conn-retry").click();
  await waitFor(() => probes === 2 && document.querySelectorAll(".repo-table tbody input:enabled").length === 2,
    "Row retry did not restore eligibility");
  find(".repo-table thead input").click();
  await waitFor(() => button("接入所选仓库")?.disabled === false,"Select all did not enable the batch");
  button("接入所选仓库").click();
  await waitFor(() => button("确认接入 2 个"),"Missing batch confirmation");
  button("确认接入 2 个").click();
  await waitFor(() => button("仅重试失败项目 (1)"),"Missing failed-only retry");
  await capture("directory-retry-light");
  button("仅重试失败项目 (1)").click();
  await waitFor(() => button("确认重试 1 个"),"Missing retry confirmation");
  button("确认重试 1 个").click();
  await waitFor(() => writes.length === 2 && find(".repo-results.success"),"Retry not settled");
  check(writes[0].length === 2 && writes[0].includes(101) && writes[0].includes(102) &&
    writes[1].join() === "102","Configured or successful repository was written again");
  button("查看已接入").click();
  await waitFor(() => find(".repo-connected[open]") && button("扫描已接入")?.disabled === false,
    "Connected repositories did not expand or scan was disabled");
  check(listings === 1,"Opening scan controls should not start scanning");
  button("扫描已接入").click();
  try {
    await waitFor(() => button("重新扫描已接入") && find(".repo-connected .repo-disconnect-btn"),"Scan results not visible");
  } catch (error) {
    throw new Error(error + " listings=" + listings + " probes=" + probes + " " + find(".repo-connected")?.textContent);
  }
  const docsAction = () => find('.repo-conn-list a[href$="/docs"]')?.closest("li").querySelector(".repo-disconnect-btn:enabled");
  check(listings === 2 && document.querySelectorAll(".repo-connected .repo-disconnect-btn").length === 3 && docsAction(),
    "Explicit scan did not reflect the successful batch and retry");
  find(".repo-connected").scrollIntoView({block:"end"});
  await capture("directory-scanned-light");
  docsAction().click();
  await waitFor(() => find("dialog[open] #dlg-rd-title")?.textContent.includes("example/studio/docs"),
    "Missing disconnect confirmation for the scanned project");
  await capture("directory-disconnect-light");
  button("取消").click();
  await waitFor(() => !find("dialog[open]") && docsAction(),"Cancel lost scan results");
  check(disconnects === 0,"Cancel disconnected a repository");
  find('.scope-results [aria-label="群组设置 example/studio"]').click();
  await waitFor(() => location.pathname === "/settings/group","Scope link did not resolve to group settings");
  const params = new URLSearchParams(location.search);
  check(location.hash === "#skill-binding" && params.get("scope") === "group:example/studio" &&
    params.get("slot") === "review" && params.get("skill") === "example:check", "Initial binding intent lost");
}
`;
