import type { DatasourceMemory, MemoryContent, RelatedMemory } from '@gist/contracts';

const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const compact = (text: string) => normalize(text).replace(/[\p{P}\p{Z}]/gu, '');
function grams(text: string): Set<string> {
    const chars = [...compact(text)];
    return new Set(chars.slice(0, -1).map((c, i) => c + chars[i + 1]));
}
function similarity(a: string, b: string): number {
    const left = grams(a),
        right = grams(b);
    if (!left.size || !right.size) return 0;
    const common = [...left].filter((g) => right.has(g)).length;
    return common < 3 ? 0 : (2 * common) / (left.size + right.size);
}

export function relatedMemories(content: MemoryContent, memories: DatasourceMemory[], excludeId?: string): RelatedMemory[] {
    return memories
        .filter((m) => m.status === 'active' && m.id !== excludeId)
        .map((memory) => {
            const sameName = normalize(content.name) === normalize(memory.name);
            const sameContent = compact(content.description) === compact(memory.description);
            const score = sameName ? 3 : sameContent ? 2 : Math.max(similarity(content.description, memory.description), similarity(content.name, memory.name));
            const reason: RelatedMemory['reason'] = sameName ? 'same_name' : sameContent ? 'same_content' : 'similar_content';
            return { memory, reason, score };
        })
        .filter((match) => match.score >= 0.55)
        .sort((a, b) => b.score - a.score || a.memory.id.localeCompare(b.memory.id))
        .slice(0, 5)
        .map(({ memory, reason }) => ({ memory, reason }));
}
