/** JSON.parse plus duplicate-key rejection, including escaped-equivalent keys. */
export function strictJsonParse(raw) {
    const result = JSON.parse(raw);
    const stack = [];
    for (let i = 0; i < raw.length; i++) {
        const c = raw[i];
        if (c === '"') {
            const start = i;
            let escaped = false;
            for (i++; i < raw.length; i++) {
                if (escaped) {
                    escaped = false;
                    continue;
                }
                if (raw[i] === '\\') {
                    escaped = true;
                    continue;
                }
                if (raw[i] === '"')
                    break;
            }
            const top = stack.at(-1);
            if (top?.kind === 'object' && top.keyExpected) {
                const key = JSON.parse(raw.slice(start, i + 1));
                if (top.keys.has(key))
                    throw new Error(`duplicate JSON key: ${key}`);
                top.keys.add(key);
                top.keyExpected = false;
            }
        }
        else if (c === '{')
            stack.push({ kind: 'object', keys: new Set(), keyExpected: true });
        else if (c === '[')
            stack.push({ kind: 'array' });
        else if (c === '}' || c === ']')
            stack.pop();
        else if (c === ',') {
            const top = stack.at(-1);
            if (top?.kind === 'object')
                top.keyExpected = true;
        }
    }
    return result;
}
//# sourceMappingURL=strict-json.js.map