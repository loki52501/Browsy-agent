// Prints an OpenAPI operation with its request/response schemas inlined to depth 4.
const s = JSON.parse(require('fs').readFileSync(process.argv[2], 'utf8'));
const [method, path] = [process.argv[3], process.argv[4]];
const op = s.paths[path][method];
const res = (o, d = 0) => {
  if (!o || typeof o !== 'object') return o;
  if (o.$ref) { if (d > 5) return o.$ref; return res(s.components.schemas[o.$ref.split('/').pop()], d + 1); }
  if (Array.isArray(o)) return o.map(x => res(x, d));
  const out = {};
  for (const [k, v] of Object.entries(o)) if (!['title'].includes(k)) out[k] = res(v, d);
  return out;
};
console.log(op.description?.slice(0, 2500));
console.log('PARAMS', JSON.stringify((op.parameters || []).map(p => [p.name, p.in, p.description?.slice(0,200)])));
console.log('BODY', JSON.stringify(res(op.requestBody?.content?.['application/json']?.schema)));
console.log('200', JSON.stringify(res((op.responses['200']||op.responses['201'])?.content?.['application/json']?.schema)));
