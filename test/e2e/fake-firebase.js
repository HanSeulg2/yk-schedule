// 테스트용 가짜 Firebase compat (Firestore 일부만). 운영 DB에 쓰지 않고 화면을 검증하기 위함.
(function () {
    class Ts {
        constructor(ms) { this.ms = ms; }
        toMillis() { return this.ms; }
        toDate() { return new Date(this.ms); }
    }
    const SENTINEL = {
        ts: { __op: 'ts' },
        union: (v) => ({ __op: 'union', v }),
        remove: (v) => ({ __op: 'remove', v }),
    };
    const store = {}; // { coll: { id: data } }
    const listeners = new Set();
    let seq = 0;
    const genId = () => 'id' + Date.now().toString(36) + (seq++);

    function resolve(prev, val) {
        if (val && val.__op === 'ts') return new Ts(Date.now());
        if (val && val.__op === 'union') return Array.from(new Set([...(prev || []), ...val.v]));
        if (val && val.__op === 'remove') return (prev || []).filter(x => !val.v.includes(x));
        if (val && typeof val === 'object' && !Array.isArray(val) && !(val instanceof Ts)) {
            const out = {};
            Object.keys(val).forEach(k => { out[k] = resolve(undefined, val[k]); });
            return out;
        }
        return val;
    }
    function write(coll, id, data, merge) {
        store[coll] = store[coll] || {};
        const prev = merge ? (store[coll][id] || {}) : {};
        const next = { ...prev };
        Object.keys(data).forEach(k => { next[k] = resolve(prev[k], data[k]); });
        store[coll][id] = next;
    }
    function notify() { setTimeout(() => listeners.forEach(fn => { try { fn(); } catch (e) { setTimeout(() => { throw e; }); } }), 0); }

    function snapDoc(coll, id) {
        const d = store[coll] && store[coll][id];
        return { id, exists: !!d, data: () => (d ? JSON.parse(JSON.stringify(d), reviveTs) : undefined) };
    }
    function reviveTs(k, v) { return v && typeof v === 'object' && 'ms' in v && Object.keys(v).length === 1 ? new Ts(v.ms) : v; }

    class Query {
        constructor(coll, filters, order, lim, after) { this.coll = coll; this.filters = filters || []; this.order = order; this.lim = lim; this.after = after; }
        where(f, op, v) { return new Query(this.coll, this.filters.concat([[f, op, v]]), this.order, this.lim, this.after); }
        orderBy(f, dir) { return new Query(this.coll, this.filters, [f, dir || 'asc'], this.lim, this.after); }
        limit(n) { return new Query(this.coll, this.filters, this.order, n, this.after); }
        startAfter(doc) { return new Query(this.coll, this.filters, this.order, this.lim, doc.id); }
        _docs() {
            let ids = Object.keys(store[this.coll] || {});
            let docs = ids.map(id => snapDoc(this.coll, id));
            this.filters.forEach(([f, op, v]) => {
                docs = docs.filter(d => { const x = d.data()[f]; return op === '==' ? x === v : true; });
            });
            if (this.order) {
                const [f, dir] = this.order;
                const val = (d) => { const x = d.data()[f]; return x && x.toMillis ? x.toMillis() : x; };
                docs.sort((a, b) => (val(a) > val(b) ? 1 : -1) * (dir === 'desc' ? -1 : 1));
            }
            if (this.after) docs = docs.slice(docs.findIndex(d => d.id === this.after) + 1);
            if (this.lim) docs = docs.slice(0, this.lim);
            return docs;
        }
        _snap() { const docs = this._docs(); return { docs, size: docs.length, empty: !docs.length, forEach: (fn) => docs.forEach(fn) }; }
        get() {
            const snap = this._snap();
            window.__fake.reads.push({ coll: this.coll, n: snap.size });
            if (window.__fake.failNextGet) { window.__fake.failNextGet = false; return Promise.reject(new Error('fake offline')); }
            return Promise.resolve(snap);
        }
        onSnapshot(cb) {
            const fn = () => cb(this._snap());
            listeners.add(fn); setTimeout(() => { try { fn(); } catch (e) { setTimeout(() => { throw e; }); } }, 0);
            return () => listeners.delete(fn);
        }
    }
    class Coll extends Query {
        constructor(name) { super(name); }
        doc(id) { return new DocRef(this.coll, id || genId()); }
        add(data) { const id = genId(); write(this.coll, id, data, false); notify(); return Promise.resolve(new DocRef(this.coll, id)); }
    }
    class DocRef {
        constructor(coll, id) { this.coll = coll; this.id = id; }
        set(data, opts) { write(this.coll, this.id, data, opts && opts.merge); notify(); return Promise.resolve(); }
        update(data) { write(this.coll, this.id, data, true); notify(); return Promise.resolve(); }
        delete() { if (store[this.coll]) delete store[this.coll][this.id]; notify(); return Promise.resolve(); }
        get() { return Promise.resolve(snapDoc(this.coll, this.id)); }
        onSnapshot(cb) { const fn = () => cb(snapDoc(this.coll, this.id)); listeners.add(fn); setTimeout(() => { try { fn(); } catch (e) { setTimeout(() => { throw e; }); } }, 0); return () => listeners.delete(fn); }
    }
    const db = {
        collection: (n) => new Coll(n),
        batch() {
            const ops = [];
            return {
                set: (ref, data, opts) => ops.push(() => write(ref.coll, ref.id, data, opts && opts.merge)),
                update: (ref, data) => ops.push(() => write(ref.coll, ref.id, data, true)),
                delete: (ref) => ops.push(() => { if (store[ref.coll]) delete store[ref.coll][ref.id]; }),
                commit: () => { ops.forEach(f => f()); notify(); return Promise.resolve(); },
            };
        },
    };
    const firestore = () => db;
    firestore.FieldValue = { serverTimestamp: () => SENTINEL.ts, arrayUnion: (...v) => SENTINEL.union(v), arrayRemove: (...v) => SENTINEL.remove(v) };
    firestore.Timestamp = { now: () => new Ts(Date.now()) };
    window.firebase = { initializeApp: () => ({}), firestore };
    window.__fake = {
        store, Ts, reads: [], failNextGet: false,
        seed(coll, id, data) { store[coll] = store[coll] || {}; store[coll][id] = data; notify(); },
        write(coll, id, data) { write(coll, id, data, true); notify(); },
    };
})();
