import Link from 'next/link';

export default function Home() {
  fetch('/proxy');
  fetch('/first');
  fetch('/paths/a/b');
  fetch('/paths');
  fetch('/item/42');
  fetch('/guarded');
  fetch('/regex/42');
  fetch('/conditional');
  fetch('/remote');
  fetch('/fr/api/two');
  fetch('/target');
  fetch('/api/items/42');
  fetch('/last');
  fetch('/landing');
  return <Link href="/fr/target">Target</Link>;
}
export function Uncalled() {}
