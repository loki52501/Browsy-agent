// Same look, from Chrome on this PC (a visible window, this PC's own connection).
import { localChrome } from '../../src/browser/local.ts';
const url = process.argv[2]!;
const session = await localChrome({ headless: false }).open();
try {
  console.log('navigate:', JSON.stringify(await session.act({ tool: 'navigate', url })));
  await session.act({ tool: 'wait', seconds: 6 });
  const page = await session.observe();
  console.log('title:', page.title, '| elements:', page.elements.length, '| text chars:', page.text.length);
  const lines = page.text.split('\n');
  const at = lines.findIndex((l) => /dune/i.test(l));
  console.log('mentions Dune:', at >= 0, '| IMAX:', /imax/i.test(page.text));
  console.log((at >= 0 ? lines.slice(Math.max(0, at - 2), at + 40) : lines.slice(0, 20)).join(' | ').slice(0, 1600));
  console.log('showtime-like elements:', page.elements.filter((e) => /\d{1,2}:\d{2}\s?(am|pm)?/i.test(e.name)).slice(0, 14).map((e) => `${e.ref} ${e.role}:${e.name}`).join(' | '));
} finally {
  await session.close();
}
