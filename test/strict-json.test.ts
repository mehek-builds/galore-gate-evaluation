import {expect,it} from 'vitest';
import {strictJsonParse} from '../src/strict-json.js';
it.each(['{"side":"buy","side":"sell"}','{"order":{"qty":5,"qty":500}}','{"s\\u0069de":"buy","side":"sell"}'])('rejects duplicate authority fields: %s',raw=>expect(()=>strictJsonParse(raw)).toThrow(/duplicate JSON key/));
it('allows equal key names in distinct nested objects and escaped quotes',()=>expect(strictJsonParse('{"a":{"id":"x\\\"y"},"b":[{"id":2},{"id":3}]}')).toEqual({a:{id:'x"y'},b:[{id:2},{id:3}]}));
