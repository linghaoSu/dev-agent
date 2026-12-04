import { getActorDisplayName, getActorInitials } from "./shared.ts";
import type { ActorIdentity } from "../api.ts";

export function ActorBadge({ identity, roleLabel }: { identity: ActorIdentity; roleLabel?: string }) {
  const name = getActorDisplayName(identity);
  const title = roleLabel ? `${roleLabel}人：${name}（@${identity.username}）` : `@${identity.username}`;

  const inner = (
    <>
      <span className="actor-avatar" aria-hidden="true">
        {identity.avatarUrl ? <img src={identity.avatarUrl} alt="" loading="lazy" /> : <span>{getActorInitials(identity)}</span>}
      </span>
      <span className="actor-name">{name}</span>
    </>
  );

  if (identity.profileUrl) {
    return (
      <a
        className="actor-badge"
        href={identity.profileUrl}
        target="_blank"
        rel="noreferrer"
        title={title}
        onClick={(event) => event.stopPropagation()}
      >
        {inner}
      </a>
    );
  }

  return (
    <span className="actor-badge" title={title}>
      {inner}
    </span>
  );
}
