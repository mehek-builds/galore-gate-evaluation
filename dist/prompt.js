/** Deliberately bounded entry draft compiler. Text never submits or signs orders. */
export function previewEntryPrompt(text) {
    if (text.length > 1000)
        return { outcome: 'CLARIFY', reason: 'PROMPT_TOO_LONG' };
    if (/^(?:can you (?:show|explain)|show|explain|what|why|do not buy|don['’]t buy)\b/i.test(text.trim()))
        return { outcome: 'READ_ONLY', reason: 'NO_EXECUTION_REQUEST' };
    let command = text.trim().replace(/^with signed [A-Za-z0-9_-]+ active,\s*/i, '').replace(/\.\s*then tell me what happened\.?$/i, '');
    command = command.replace(/at\s+(?:a\s+)?\$(\d+(?:\.\d{1,2})?)\s+limit/gi, 'limit $1').replace(/with\s+(?:a\s+)?\$(\d+(?:\.\d{1,2})?)\s+stop/gi, 'stop $1');
    const match = /^buy\s+(?:(\d+)\s+(?:shares?\s+(?:of\s+)?)?|\$(\d+(?:\.\d{1,2})?)\s+(?:of\s+)?)?([A-Z]{1,5}(?:\.[A-Z])?)\s+(?:at\s+)?(?:a\s+)?limit\s*\$?(\d+(?:\.\d{1,2})?)\s*[,;]?\s*(?:with\s+(?:a\s+)?)?stop\s*\$?(\d+(?:\.\d{1,2})?)\s*[.!]?$/i.exec(command);
    if (!match || (!match[1] && !match[2]))
        return { outcome: 'CLARIFY', reason: 'EXPLICIT_SUPPORTED_FIELDS_REQUIRED' };
    return { outcome: 'DRAFT', reason: 'SIGNATURE_AND_PROTECTION_POLICY_REQUIRED', fields: { symbol: match[3].toUpperCase(), ...(match[1] ? { qty: Number(match[1]) } : { notionalUsd: Number(match[2]) }), limitPrice: Number(match[4]), stopPrice: Number(match[5]) } };
}
//# sourceMappingURL=prompt.js.map