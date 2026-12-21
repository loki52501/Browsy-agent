// Does the ingest route take this key, and does it take OTLP/JSON as well as protobuf?
import { call, show } from './lib.ts';
import { toJson, toProtobuf, randHex } from './otlp.ts';

const now = Date.now();
const traceId = randHex(16);
const spans = [{ traceId, spanId: randHex(8), name: 'probe.auth', startMs: now - 50, endMs: now, attrs: { 'openinference.span.kind': 'CHAIN' } }];
const res = { 'service.name': 'browsy-probe' };

show('ingest protobuf', await call('POST', '/traces', { raw: toProtobuf(res, spans) }));
show('ingest json', await call('POST', '/traces', { json: toJson(res, spans) }));
show('ingest no auth', await call('POST', '/traces', { raw: toProtobuf(res, spans), headers: { Authorization: 'Bearer nope' } }));
