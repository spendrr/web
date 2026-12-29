// The "@domain" half of a payment address. The end of a long host is what says
// who owns it ("getalby.com.evil.example" is evil.example), so that part is
// strong whenever something stands in front of it.
import { splitHost } from "../lib/chat/links";

export function HostText({ host, strong = false }: { host: string; strong?: boolean }) {
  const { sub, main } = splitHost(host);
  // `strong`: the front was already left out, so the owner stands out even with nothing before it.
  if (!sub && !strong) return <>{host}</>;
  return (
    <>
      {sub}
      <b className="host-main">{main}</b>
    </>
  );
}

export function DomainText({ value }: { value: string }) {
  return (
    <>
      @<HostText host={value.replace(/^@/, "")} />
    </>
  );
}
