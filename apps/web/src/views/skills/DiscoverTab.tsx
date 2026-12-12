import { Check, Download, Package, Search } from "lucide-react";
import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";

import { ApiError, searchSkills, type SkillSearchHit } from "../../api.ts";
import { EmptyPanel } from "../../components/EmptyPanel.tsx";
import { skillOwnerLabel, skillPackagePath } from "./model.ts";

interface HitGroup {
  packageName: string;
  first: SkillSearchHit;
  hits: SkillSearchHit[];
}

/** Wraps each occurrence of `needle` in <mark>, case-insensitively. */
function highlight(text: string, needle: string) {
  const query = needle.trim();
  if (!query) return text;
  const parts: ReactNode[] = [];
  const lower = text.toLowerCase();
  const target = query.toLowerCase();
  let from = 0;
  let index = lower.indexOf(target);
  while (index !== -1) {
    if (index > from) parts.push(text.slice(from, index));
    parts.push(<mark key={index}>{text.slice(index, index + query.length)}</mark>);
    from = index + query.length;
    index = lower.indexOf(target, from);
  }
  if (from < text.length) parts.push(text.slice(from));
  return parts;
}

/**
 * Search every public package's skills (brief §4.5). The server answers per
 * skill; hits are folded per package so a package with nine matching skills
 * shows one block and one import, not nine.
 */
export function DiscoverTab({
  listed,
  onImport,
  onUnauthorized,
}: {
  /** Package names already on the caller's list. */
  listed: ReadonlySet<string>;
  onImport: (name: string, pinsOnBind: boolean) => void;
  onUnauthorized: () => void;
}) {
  const [query, setQuery] = useState("");
  const [submitted, setSubmitted] = useState<string | null>(null);
  const [hits, setHits] = useState<SkillSearchHit[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const search = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setHits(await searchSkills(query));
      setSubmitted(query);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) onUnauthorized();
      else setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  const groups = useMemo(() => {
    const byPackage = new Map<string, HitGroup>();
    for (const hit of hits ?? []) {
      const group = byPackage.get(hit.packageName);
      if (group) group.hits.push(hit);
      else byPackage.set(hit.packageName, { packageName: hit.packageName, first: hit, hits: [hit] });
    }
    return [...byPackage.values()];
  }, [hits]);

  return (
    <>
      <form className="skill-toolbar" onSubmit={(event) => void search(event)} role="search">
        <label className="skill-filter skill-filter-wide">
          <Search aria-hidden="true" size={13} />
          <input
            aria-label="搜索所有公开技能"
            className="input"
            onChange={(event) => setQuery(event.target.value)}
            placeholder="按包名、技能名或描述搜索所有公开技能"
            type="search"
            value={query}
          />
        </label>
        <button className="btn" disabled={busy} type="submit">{busy ? "搜索中" : "搜索"}</button>
        <span className="skill-toolbar-note">所有技能包都是公开的；引入后，包会出现在你（或所选项目 / group）的绑定候选里。</span>
      </form>
      {error ? <div className="notice error" role="alert">{error}</div> : null}
      {hits === null ? (
        <section className="panel">
          <EmptyPanel label="搜索其他人登记的技能" hint="例如 review、i18n、design。group 包在所属 group 及其子项目里不用引入就能绑定。" />
        </section>
      ) : (
        <section className="panel" aria-labelledby="skill-discover-heading">
          <div className="panel-head">
            <h2 id="skill-discover-heading">{submitted ? `「${submitted}」的搜索结果` : "全部公开技能"}</h2>
            <span className="cnt">{groups.length} 个包 · {hits.length} 个技能</span>
          </div>
          {groups.length === 0 ? <EmptyPanel label="没有匹配的技能" hint="换个关键字试试。" /> : (
            <ul className="skill-discover-list">
              {groups.map((group) => {
                const inList = listed.has(group.packageName);
                const pinsOnBind = group.first.scope === "personal" && !group.first.mine;
                return (
                  <li className="skill-discover-hit" data-testid="skill-discover-hit" key={group.packageName}>
                    <div className="skill-discover-head">
                      <Package aria-hidden="true" size={13} />
                      {inList ? (
                        <Link className="skill-pkg-name" to={skillPackagePath(group.packageName)}>{group.packageName}</Link>
                      ) : <code className="skill-pkg-name-static">{group.packageName}</code>}
                      <span className={`skill-owner ${group.first.scope}`}>{skillOwnerLabel(group.first)}</span>
                      <span className="skill-toolbar-spacer" />
                      {inList ? (
                        <span className="skill-in-list"><Check aria-hidden="true" size={12} /> 已在你的列表</span>
                      ) : (
                        <button className="btn btn-sm btn-primary" onClick={() => onImport(group.packageName, pinsOnBind)} type="button">
                          <Download aria-hidden="true" size={12} />
                          引入到…
                        </button>
                      )}
                    </div>
                    <ul className="skill-discover-skills">
                      {group.hits.map((hit) => (
                        <li key={hit.qualifiedName}>
                          <code>{highlight(hit.skill.name, submitted ?? "")}</code>
                          <p>{hit.skill.description ? highlight(hit.skill.description, submitted ?? "") : <span className="muted">（没有描述）</span>}</p>
                        </li>
                      ))}
                    </ul>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}
    </>
  );
}
