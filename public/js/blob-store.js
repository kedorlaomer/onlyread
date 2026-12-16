const DB_NAME = 'onlyread';
const DB_VERSION = 1;
const STORE_NAME = 'data';

let db = null;
const memoryCache = {};

function openDB() {
    return new Promise((resolve, reject) => {
        if (db) {
            resolve(db);
            return;
        }
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        
        request.onerror = () => {
            reject(request.error);
        };
        
        request.onsuccess = () => {
            db = request.result;
            resolve(db);
        };
        
        request.onupgradeneeded = (event) => {
            const database = event.target.result;
            if (!database.objectStoreNames.contains(STORE_NAME)) {
                database.createObjectStore(STORE_NAME);
            }
        };
    });
}

function dbGet(key) {
    return new Promise(async (resolve, reject) => {
        const database = await openDB();
        const transaction = database.transaction(STORE_NAME, 'readonly');
        const store = transaction.objectStore(STORE_NAME);
        const request = store.get(key);
        
        request.onsuccess = () => {
            resolve(request.result ?? null);
        };
        
        request.onerror = () => {
            reject(request.error);
        };
    });
}

function dbSet(key, value) {
    return new Promise(async (resolve, reject) => {
        const database = await openDB();
        const transaction = database.transaction(STORE_NAME, 'readwrite');
        const store = transaction.objectStore(STORE_NAME);
        const request = store.put(value, key);
        
        request.onsuccess = () => {
            resolve();
        };
        
        request.onerror = () => {
            reject(request.error);
        };
    });
}

function dbGetAllForUser(userId) {
    return new Promise(async (resolve, reject) => {
        const database = await openDB();
        const transaction = database.transaction(STORE_NAME, 'readonly');
        const store = transaction.objectStore(STORE_NAME);
        
        const result = {};
        let pending = 1;
        
        function done() {
            pending--;
            if (pending === 0) {
                resolve(result);
            }
        }
        
        const keyRequest = store.getAllKeys();
        keyRequest.onsuccess = () => {
            const prefix = `blob_${userId}_`;
            const keysToFetch = keyRequest.result.filter(k => typeof k === 'string' && k.startsWith(prefix));
            pending = keysToFetch.length;
            
            if (pending === 0) {
                resolve(result);
                return;
            }
            
            for (const key of keysToFetch) {
                const valueRequest = store.get(key);
                valueRequest.onsuccess = () => {
                    const shortKey = key.replace(prefix, '');
                    result[shortKey] = valueRequest.result;
                    done();
                };
                valueRequest.onerror = () => done();
            }
        };
        keyRequest.onerror = () => reject(keyRequest.error);
    });
}

function validateUUID(uuid) {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    return uuidRegex.test(uuid);
}

function getStorageKey(userId, key) {
    if (!validateUUID(userId)) {
        throw new Error(`Invalid UUID: ${userId}`);
    }
    return `blob_${userId}_${key}`;
}

export function createBlobStore() {
    let worker = null;
    let currentUserId = null;
    let ready = false;
    let blobAvailable = false;
    const pendingCallbacks = [];
    let syncTimeout = null;
    const SYNC_DEBOUNCE_MS = 500;
    let lastSync = null;
    let initialSyncComplete = false;
    let resolvingConflict = false;
    let serverKnownItems = new Map(); // feedUrl -> Set<guid||link> confirmed on server
    let pendingUploadItems = null;    // Map<feedUrl, Set<id>> for items currently being uploaded
    let compactedThisSession = false; // one-time blob compaction trigger per session
    let sweptThisSession = false; // one-time expiry-sweep trigger per session
    let contentFetchInFlight = false; // guards against overlapping content backfills
    let lastContentFillAt = 0;

    // Strip content-heavy fields (description, enclosure, addedDate) before upload.
    // The server only needs identity + read-state + minimal display fields; content
    // is cached locally and refetched from the RSS feed itself. Exception: read-later
    // items are manually saved (no source feed to refetch from) and their description
    // is published in the outbound feed, so keep it for those.
    function projectItemForUpload(item, keepDescription) {
        const out = { link: item.link };
        if (item.guid != null) out.guid = item.guid;
        if (item.title != null) out.title = item.title;
        if (item.pubDate != null) out.pubDate = item.pubDate;
        if (item.unread != null) out.unread = item.unread;
        if (keepDescription && item.description != null) out.description = item.description;
        return out;
    }

    // Full descriptions are mirrored to per-item blobs on the server (see
    // projectItemForUpload above for why they stay out of the user-data blob). The
    // server copy is the cross-device fallback: an item that has rolled off its feed
    // still shows its text on a device that never had it locally.
    const CONTENT_BATCH_ITEMS = 50;
    const CONTENT_FILL_INTERVAL_MS = 5 * 60 * 1000;
    const contentPending = new Map(); // itemId -> description, queued but not sent
    const contentSent = new Set(); // itemId, already uploaded this session
    let contentFlushTimer = null;

    function queueItemContent(feeds) {
        for (const feed of (feeds || [])) {
            for (const item of (feed.items || [])) {
                const id = item.guid || item.link;
                if (!id || typeof item.description !== 'string' || !item.description.trim()) continue;
                if (contentSent.has(id) || contentPending.has(id)) continue;
                contentPending.set(id, item.description);
            }
        }
        if (contentFlushTimer) return;
        contentFlushTimer = setTimeout(() => {
            contentFlushTimer = null;
            flushItemContent();
        }, 1000);
    }

    function flushItemContent() {
        if (!worker || contentPending.size === 0) return;

        const batch = [...contentPending.entries()].slice(0, CONTENT_BATCH_ITEMS);
        for (const [id] of batch) {
            contentPending.delete(id);
            contentSent.add(id);
        }
        worker.postMessage({
            type: 'uploadContent',
            payload: { items: batch.map(([id, description]) => ({ id, description })) }
        });

        // Whatever didn't fit goes out with the next flush (or the next session).
        if (contentPending.size > 0 && !contentFlushTimer) {
            contentFlushTimer = setTimeout(() => {
                contentFlushTimer = null;
                flushItemContent();
            }, 2000);
        }
    }

    // Items the local cache has no text for: these are the ones worth asking the
    // server for.
    function collectItemsNeedingContent(feeds) {
        const ids = [];
        for (const feed of (feeds || [])) {
            for (const item of (feed.items || [])) {
                const id = item.guid || item.link;
                if (!id) continue;
                if (typeof item.description === 'string' && item.description.trim()) continue;
                if (ids.includes(id)) continue;
                ids.push(id);
            }
        }
        return ids;
    }

    // Fills in descriptions the server has but this device doesn't, then re-renders.
    // Throttled so a sync loop can't turn into a request per merge.
    async function fillContentFromServer() {
        if (!worker || !initialSyncComplete || contentFetchInFlight) return;
        const now = Date.now();
        if (now - lastContentFillAt < CONTENT_FILL_INTERVAL_MS) return;

        const feeds = memoryCache[getStorageKey(currentUserId, 'feeds')];
        const ids = collectItemsNeedingContent(Array.isArray(feeds) ? feeds : []);
        if (ids.length === 0) return;

        contentFetchInFlight = true;
        lastContentFillAt = now;
        try {
            worker.postMessage({ type: 'fetchContent', payload: { ids } });
        } catch (e) {
            contentFetchInFlight = false;
        }
    }

    // Applies descriptions handed back by the worker, writing through to IndexedDB.
    async function applyFetchedContent(items) {
        if (!Array.isArray(items) || items.length === 0) return;
        if (!currentUserId) return;

        const storageKey = getStorageKey(currentUserId, 'feeds');
        const feeds = memoryCache[storageKey];
        if (!Array.isArray(feeds)) return;

        const byId = new Map(items.map(item => [item.id, item.description]));
        let changed = false;
        for (const feed of feeds) {
            for (const item of (feed.items || [])) {
                const id = item.guid || item.link;
                if (!id) continue;
                const description = byId.get(id);
                if (!description) continue;
                if (typeof item.description === 'string' && item.description.trim()) continue;
                item.description = description;
                changed = true;
            }
        }
        if (!changed) return;

        memoryCache[storageKey] = feeds;
        await dbSet(storageKey, feeds);
        window.dispatchEvent(new CustomEvent('onlyread:dataUpdated'));
    }

    // Returns { feeds, uploading } with only items the server doesn't have yet,
    // or null if there is nothing new to upload.
    function buildSyncPayload() {
        const feeds = memoryCache[getStorageKey(currentUserId, 'feeds')];
        if (!feeds || !Array.isArray(feeds)) return null;

        const filteredFeeds = [];
        const uploading = new Map();

        for (const feed of feeds) {
            if (!feed.url) continue;
            const keepDescription = feed.url.startsWith('readlater:');
            const knownIds = serverKnownItems.get(feed.url);
            const allItems = feed.items || [];

            if (!knownIds) {
                // Feed not yet on server — upload everything (stripped)
                filteredFeeds.push({ ...feed, items: allItems.map(i => projectItemForUpload(i, keepDescription)) });
                uploading.set(feed.url, new Set(allItems.map(i => i.guid || i.link).filter(Boolean)));
            } else {
                const newItems = allItems.filter(item => {
                    const id = item.guid || item.link;
                    return id && !knownIds.has(id);
                });
                if (newItems.length > 0) {
                    filteredFeeds.push({ ...feed, items: newItems.map(i => projectItemForUpload(i, keepDescription)) });
                    uploading.set(feed.url, new Set(newItems.map(i => i.guid || i.link).filter(Boolean)));
                }
            }
        }

        if (filteredFeeds.length === 0) return null;
        return { feeds: filteredFeeds, uploading };
    }

    // Merge server feeds into local feeds. Server is authoritative for membership and
    // unread state; local is authoritative for content fields (description, etc.) since
    // those are no longer uploaded. Local-only items/feeds (newly added, not yet synced)
    // are preserved.
    function mergeFeeds(serverFeeds, localFeeds) {
        const localByUrl = new Map((localFeeds || []).map(f => [f.url, f]));
        const serverUrls = new Set(serverFeeds.map(f => f.url));
        const merged = [];

        for (const serverFeed of serverFeeds) {
            const localFeed = localByUrl.get(serverFeed.url);
            if (!localFeed) {
                merged.push(serverFeed);
                continue;
            }

            const localItemsById = new Map();
            for (const item of (localFeed.items || [])) {
                const id = item.guid || item.link;
                if (id) localItemsById.set(id, item);
            }

            const serverItemIds = new Set();
            const mergedItems = [];

            for (const serverItem of (serverFeed.items || [])) {
                const id = serverItem.guid || serverItem.link;
                if (id) serverItemIds.add(id);
                const localItem = id ? localItemsById.get(id) : null;
                if (localItem) {
                    // Keep local content; take server's unread (it's the cross-device truth)
                    mergedItems.push({ ...serverItem, ...localItem, unread: serverItem.unread ?? localItem.unread });
                } else {
                    mergedItems.push(serverItem);
                }
            }

            // Local-only items not yet uploaded
            for (const localItem of (localFeed.items || [])) {
                const id = localItem.guid || localItem.link;
                if (id && !serverItemIds.has(id)) mergedItems.push(localItem);
            }

            merged.push({ ...serverFeed, ...localFeed, items: mergedItems });
        }

        // Local-only feeds not yet uploaded
        for (const localFeed of (localFeeds || [])) {
            if (!serverUrls.has(localFeed.url)) merged.push(localFeed);
        }

        return merged;
    }

    function sendSync() {
        if (!worker || !initialSyncComplete || resolvingConflict) return;
        const result = buildSyncPayload();
        if (!result) return;
        pendingUploadItems = result.uploading;
        worker.postMessage({ type: 'sync', payload: { data: { feeds: result.feeds }, lastSync } });
    }

    function ensureReady() {
        return new Promise((resolve) => {
            if (ready) {
                resolve();
            } else {
                pendingCallbacks.push(resolve);
            }
        });
    }

    function processPendingCallbacks() {
        while (pendingCallbacks.length > 0) {
            const callback = pendingCallbacks.shift();
            callback();
        }
    }

    return {
        async init(userId) {
            if (!validateUUID(userId)) {
                throw new Error(`Invalid UUID: ${userId}`);
            }
            currentUserId = userId;

            try {
                await openDB();
                const allData = await dbGetAllForUser(userId);
                for (const [key, value] of Object.entries(allData)) {
                    const storageKey = getStorageKey(userId, key);
                    memoryCache[storageKey] = value;
                }
                blobAvailable = true;
            } catch (e) {
                blobAvailable = false;
            }

            worker = new Worker('js/blob-worker.js', { type: 'module' });

            worker.onmessage = (e) => {
                const { type, data, payload } = e.data;

                switch (type) {
                    case 'ready':
                        blobAvailable = e.data.blobAvailable;
                        ready = true;
                        processPendingCallbacks();
                        break;

                    case 'syncFromBlob':
                        (async () => {
                            resolvingConflict = false;
                            console.log('[blob-store] syncFromBlob received:', { dataKeys: Object.keys(data), updatedAt: data.updatedAt });
                            if (data.feeds && Array.isArray(data.feeds)) {
                                serverKnownItems = new Map();
                                for (const feed of data.feeds) {
                                    if (!feed.url) continue;
                                    const ids = new Set();
                                    for (const item of (feed.items || [])) {
                                        const id = item.guid || item.link;
                                        if (id) ids.add(id);
                                    }
                                    serverKnownItems.set(feed.url, ids);
                                }
                            }
                            for (const [key, value] of Object.entries(data)) {
                                const storageKey = getStorageKey(userId, key);
                                let toStore = value;
                                if (key === 'feeds' && Array.isArray(value)) {
                                    const localFeeds = memoryCache[storageKey];
                                    toStore = mergeFeeds(value, Array.isArray(localFeeds) ? localFeeds : []);
                                }
                                memoryCache[storageKey] = toStore;
                                await dbSet(storageKey, toStore);
                            }
                            if (data.updatedAt) {
                                lastSync = data.updatedAt;
                                console.log('[blob-store] Updated lastSync to:', lastSync);
                            } else {
                                // Server has no updatedAt - set lastSync to now so we can proceed
                                lastSync = new Date().toISOString();
                                console.log('[blob-store] No updatedAt in syncFromBlob response, set lastSync to now:', lastSync);
                            }
                            initialSyncComplete = true;
                            console.log('[blob-store] Initial sync complete');
                            window.dispatchEvent(new CustomEvent('onlyread:dataUpdated'));
                            window.dispatchEvent(new CustomEvent('onlyread:syncStatus', { detail: { phase: 'synced' } }));
                            sendSync();
                            if (!compactedThisSession && worker) {
                                compactedThisSession = true;
                                worker.postMessage({ type: 'compact' });
                            }
                            // Items that arrived from the server without text (they rolled
                            // off their feed before this device ever saw them) get theirs
                            // back from the per-item content blobs.
                            fillContentFromServer();
                            if (!sweptThisSession && worker) {
                                sweptThisSession = true;
                                worker.postMessage({ type: 'sweepContent' });
                            }
                        })();
                        break;

                    case 'requestData':
                        if (!initialSyncComplete) break;
                        sendSync();
                        break;

                    case 'conflict':
                        console.log('[blob-store] Received conflict from worker:', payload);
                        lastSync = null;
                        resolvingConflict = true;
                        if (syncTimeout) { clearTimeout(syncTimeout); syncTimeout = null; }
                        console.log('[blob-store] Cleared lastSync due to conflict, triggering syncFromBlob');
                        worker.postMessage({ type: 'syncFromBlob' });
                        break;

                    case 'synced':
                        if (e.data.updatedAt) {
                            lastSync = e.data.updatedAt;
                            console.log('[blob-store] Updated lastSync after sync:', lastSync);
                        }
                        if (pendingUploadItems) {
                            for (const [feedUrl, ids] of pendingUploadItems) {
                                const existing = serverKnownItems.get(feedUrl);
                                if (existing) {
                                    for (const id of ids) existing.add(id);
                                } else {
                                    serverKnownItems.set(feedUrl, new Set(ids));
                                }
                            }
                            pendingUploadItems = null;
                        }
                        window.dispatchEvent(new CustomEvent('onlyread:syncStatus', { detail: { phase: 'synced' } }));
                        break;

                    case 'syncProgress':
                        window.dispatchEvent(new CustomEvent('onlyread:syncStatus', { detail: payload }));
                        break;

                    case 'content':
                        contentFetchInFlight = false;
                        (async () => { await applyFetchedContent(payload?.items); })();
                        break;

                    case 'compacted':
                        if (e.data.updatedAt) lastSync = e.data.updatedAt;
                        break;

                    case 'syncFromBlobError':
                        console.log('[blob-store] syncFromBlob failed:', payload?.error, '— retrying in 30s');
                        setTimeout(() => {
                            if (worker) worker.postMessage({ type: 'syncFromBlob' });
                        }, 30000);
                        break;
                }
            };

            worker.postMessage({
                type: 'init',
                payload: { userId }
            });

            await ensureReady();
        },

        get(key) {
            if (!currentUserId) throw new Error('Store not initialized');
            const storageKey = getStorageKey(currentUserId, key);
            return memoryCache[storageKey] ?? null;
        },

        set(key, value) {
            if (!currentUserId) throw new Error('Store not initialized');
            const storageKey = getStorageKey(currentUserId, key);
            memoryCache[storageKey] = value;

            // Every path that adds items (feed refetch, read-later save, import) lands
            // here, so it's the one place that can mirror descriptions server-side.
            if (key === 'feeds' && Array.isArray(value)) queueItemContent(value);

            if (!initialSyncComplete || resolvingConflict) return;

            if (syncTimeout) clearTimeout(syncTimeout);
            syncTimeout = setTimeout(sendSync, SYNC_DEBOUNCE_MS);
        },

        getAll() {
            if (!currentUserId) return {};
            const prefix = `blob_${currentUserId}_`;
            const result = {};
            for (const key of Object.keys(memoryCache)) {
                if (key.startsWith(prefix)) {
                    const shortKey = key.replace(prefix, '');
                    result[shortKey] = memoryCache[key];
                }
            }
            return result;
        },

        syncNow() {
            if (!worker) return;
            worker.postMessage({ type: 'syncFromBlob' });
        },

        destroy() {
            if (syncTimeout) {
                clearTimeout(syncTimeout);
                syncTimeout = null;
            }
            if (worker) {
                worker.postMessage({ type: 'stop' });
                worker.terminate();
                worker = null;
            }
            ready = false;
            currentUserId = null;
        },

        // Publish / rotate / unpublish a read-later list's outbound feed. Returns the
        // server response ({ success, public, shareToken }) so the caller can show the
        // share URL. Updates the local feed's public/shareToken to match.
        async shareListAction(feedUrl, action) {
            if (!currentUserId) return { success: false, error: 'Not ready' };
            try {
                const res = await fetch(`/.netlify/functions/store/${currentUserId}?feedUrl=${encodeURIComponent(feedUrl)}`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ action })
                });
                const result = await res.json();
                if (res.ok && result.success) {
                    const feedsKey = `blob_${currentUserId}_feeds`;
                    const feeds = memoryCache[feedsKey];
                    const feed = Array.isArray(feeds) ? feeds.find(f => f.url === feedUrl) : null;
                    if (feed) {
                        feed.public = result.public;
                        if (result.shareToken) feed.shareToken = result.shareToken;
                        else delete feed.shareToken;
                        await dbSet(feedsKey, feeds);
                    }
                    return result;
                }
                return { success: false, error: result.error || 'Request failed' };
            } catch (e) {
                return { success: false, error: e.message };
            }
        },

        async deleteFeed(feedUrl) {
            if (!currentUserId) return;
            const prefix = `blob_${currentUserId}_`;
            const feedsKey = `${prefix}feeds`;
            const feeds = memoryCache[feedsKey];
            if (!feeds || !Array.isArray(feeds)) return;

            const filtered = feeds.filter(f => f.url !== feedUrl);
            memoryCache[feedsKey] = filtered;
            await dbSet(feedsKey, filtered);
            // Drop server-known tracking so a future re-add re-uploads cleanly.
            serverKnownItems.delete(feedUrl);
            if (worker) {
                worker.postMessage({ type: 'deleteFeed', payload: { feedUrl } });
            }
        },

        async markFeedAsRead(feedUrl) {
            if (!currentUserId) return;
            const prefix = `blob_${currentUserId}_`;
            const feedsKey = `${prefix}feeds`;
            const feeds = memoryCache[feedsKey];
            if (!feeds || !Array.isArray(feeds)) return;

            const feedIndex = feeds.findIndex(f => f.url === feedUrl);
            if (feedIndex === -1) return;

            if (feeds[feedIndex].items) {
                for (const item of feeds[feedIndex].items) {
                    item.unread = false;
                }
            }
            
            memoryCache[feedsKey] = feeds;
            await dbSet(feedsKey, feeds);
            if (worker) {
                worker.postMessage({
                    type: 'markAllRead',
                    payload: { feedUrl }
                });
            }
        },

        async markItemReadState(feedUrl, itemLink, itemGuid, isRead) {
            if (!currentUserId) return;
            const prefix = `blob_${currentUserId}_`;
            const feedsKey = `${prefix}feeds`;
            const feeds = memoryCache[feedsKey];
            if (!feeds || !Array.isArray(feeds)) return;

            const feedIndex = feeds.findIndex(f => f.url === feedUrl);
            if (feedIndex === -1) return;

            // Match on the canonical guid||link identity. Prefer the caller-supplied
            // guid: a link is not unique (some feeds carry several items sharing one
            // link via distinct guids), so a link-only lookup can hit the wrong item.
            if (feeds[feedIndex].items) {
                for (const item of feeds[feedIndex].items) {
                    const hit = (itemGuid != null && item.guid === itemGuid) ||
                        (itemGuid == null && item.link === itemLink);
                    if (hit) {
                        item.unread = !isRead;
                        break;
                    }
                }
            }
            
            memoryCache[feedsKey] = feeds;
            await dbSet(feedsKey, feeds);
            if (worker) {
                worker.postMessage({
                    type: isRead ? 'markItemRead' : 'markItemUnread',
                    payload: { feedUrl, itemLink, itemGuid }
                });
            }
        }
    };
}
