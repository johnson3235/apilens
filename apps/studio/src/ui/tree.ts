import type { Collection, CollectionItem, StudioFolder, StudioRequest } from '@apilens/studio-core';

export const uid = (): string => Math.random().toString(36).slice(2, 10);

export function newRequest(name = 'New request'): StudioRequest {
  return { kind: 'request', id: uid(), name, method: 'GET', url: '{{baseUrl}}/', query: [], headers: [], body: { mode: 'none' }, auth: { type: 'inherit' }, assertions: [], extract: [] };
}

export function newFolder(name = 'New flow'): StudioFolder {
  return { kind: 'folder', id: uid(), name, items: [] };
}

export function findItem(items: CollectionItem[], id: string): CollectionItem | null {
  for (const item of items) {
    if (item.id === id) return item;
    if (item.kind === 'folder') {
      const found = findItem(item.items, id);
      if (found) return found;
    }
  }
  return null;
}

export function replaceItem(items: CollectionItem[], id: string, next: CollectionItem): CollectionItem[] {
  return items.map((item) => {
    if (item.id === id) return next;
    if (item.kind === 'folder') return { ...item, items: replaceItem(item.items, id, next) };
    return item;
  });
}

export function removeItem(items: CollectionItem[], id: string): CollectionItem[] {
  return items
    .filter((item) => item.id !== id)
    .map((item) => (item.kind === 'folder' ? { ...item, items: removeItem(item.items, id) } : item));
}

/** Adds `item` inside the folder `parentId`, or at the collection root. */
export function addItem(collection: Collection, parentId: string | null, item: CollectionItem): Collection {
  if (!parentId || parentId === collection.id) return { ...collection, items: [...collection.items, item] };
  const insert = (items: CollectionItem[]): CollectionItem[] =>
    items.map((entry) => (entry.kind === 'folder' ? (entry.id === parentId ? { ...entry, items: [...entry.items, item] } : { ...entry, items: insert(entry.items) }) : entry));
  return { ...collection, items: insert(collection.items) };
}

/** Moves an item one place up or down among its siblings. */
export function moveItem(items: CollectionItem[], id: string, delta: -1 | 1): CollectionItem[] {
  const index = items.findIndex((item) => item.id === id);
  if (index >= 0) {
    const target = index + delta;
    if (target < 0 || target >= items.length) return items;
    const copy = [...items];
    [copy[index], copy[target]] = [copy[target]!, copy[index]!];
    return copy;
  }
  return items.map((item) => (item.kind === 'folder' ? { ...item, items: moveItem(item.items, id, delta) } : item));
}

export function countRequests(items: CollectionItem[]): number {
  return items.reduce((total, item) => total + (item.kind === 'request' ? 1 : countRequests(item.items)), 0);
}

/** The collection that holds item `id`. */
export function ownerOf(collections: Collection[], id: string): Collection | null {
  return collections.find((collection) => collection.id === id || findItem(collection.items, id) !== null) ?? null;
}
