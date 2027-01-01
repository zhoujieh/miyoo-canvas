import assert from 'node:assert/strict';
import { applyGroupOp, GROUP_OPS } from '../../../server/src/domains/changes/edits-groups.mjs';

export function createHarness(initialCanvas, initialLayout = { schema: 'miyoo/0', nodes: {} }) {
  let etagSeq = 1;
  const state = {
    data: {
      canvas: structuredClone(initialCanvas),
      view: structuredClone(initialCanvas),
      layout: structuredClone(initialLayout),
      devices: {},
      etags: { canvas: 'c1', layout: 'l1' },
    },
  };
  const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const reject = (status, code, path, message) => { throw Object.assign(new Error(message), { status, code, path }); };
  const helpers = {
    object,
    reject,
    requireObject: (v, fields, at, ext) => {
      if (!object(v) || Object.keys(v).some(k => !fields.includes(k) && !(ext && k.startsWith('x-')))) reject(422, 'PATCH_INVALID', at, 'bad');
    },
    requireId: (v, at) => { if (typeof v !== 'string' || !/^[a-z][a-z0-9_-]{1,63}$/.test(v)) reject(422, 'PATCH_INVALID', at, 'bad id'); },
    assignFields: (t, c) => { for (const [k, v] of Object.entries(c)) { if (v === null) delete t[k]; else t[k] = v; } },
    collectCanvasIds: d => {
      const s = new Set();
      for (const k of ['groups', 'pages', 'scenes', 'links', 'elements']) for (const x of d[k] ?? []) if (x?.id) s.add(x.id);
      return s;
    },
    removeScenesById: (d, ids) => {
      d.scenes = (d.scenes ?? []).filter(x => !ids.has(x?.id));
      for (const x of d.scenes) if (x?.variantOf && ids.has(x.variantOf)) delete x.variantOf;
      if (Array.isArray(d.links)) d.links = d.links.filter(l => !ids.has(l?.from) && !ids.has(l?.to));
    },
    resolveRestoredItems: (entries, list) => {
      for (const e of [...entries].sort((a, b) => a.index - b.index)) list.splice(Math.min(e.index, list.length), 0, structuredClone(e.item));
    },
    restoreScenesPayload: (d, body) => {
      d.scenes ??= [];
      helpers.resolveRestoredItems(body.scenes, d.scenes);
      if (body.links) { d.links ??= []; helpers.resolveRestoredItems(body.links, d.links); }
      if (body.variants) for (const v of body.variants) { const t = d.scenes.find(x => x.id === v.id); if (t) t.variantOf = v.variantOf; }
    },
  };

  async function patchDocument(name, body) {
    if (name === 'canvas') {
      const next = structuredClone(state.data.canvas);
      assert.ok(GROUP_OPS.has(body.op), `unexpected op: ${body.op}`);
      applyGroupOp(next, body, helpers);
      state.data.canvas = next;
      state.data.view = structuredClone(next);
      state.data.etags.canvas = `c${++etagSeq}`;
      return { ok: true, data: next, etag: state.data.etags.canvas };
    }
    if (name === 'layout') {
      const next = structuredClone(state.data.layout);
      next.nodes ??= {};
      for (const [id, val] of Object.entries(body.nodes)) {
        if (val === null) delete next.nodes[id];
        else {
          const merged = { ...next.nodes[id], ...val };
          for (const k of Object.keys(merged)) if (merged[k] === null) delete merged[k];
          next.nodes[id] = merged;
        }
      }
      state.data.layout = next;
      state.data.etags.layout = `l${++etagSeq}`;
      return { ok: true, data: next, etag: state.data.etags.layout };
    }
    throw new Error('unsupported doc');
  }

  return { state, patchDocument };
}
