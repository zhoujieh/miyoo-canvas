import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validate } from '../src/validate.mjs';

test('[业务] canvas.elements 支持自由文本与图片元素且向后兼容旧文档', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'miyoo-schema-el-'));
  try {
    mkdirSync(path.join(dir, 'assets'), { recursive: true });
    writeFileSync(path.join(dir, 'assets', 'pasted-1.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const legacyIssues = await validate({
      canvas: { schema: 'miyoo/0', scenes: [] },
    }, { descDir: dir });
    assert.equal(legacyIssues.filter(item => item.level === 'error').length, 0);

    const validIssues = await validate({
      canvas: {
        schema: 'miyoo/0',
        scenes: [],
        elements: [
          { id: 'txt-1', kind: 'text', text: '设计备注', fontSize: 16 },
          { id: 'img-1', kind: 'image', src: 'assets/pasted-1.png', naturalWidth: 200, naturalHeight: 120 },
        ],
      },
      layout: {
        schema: 'miyoo/0',
        nodes: {
          'txt-1': { x: 100, y: 80, w: 180, h: 40 },
          'img-1': { x: 320, y: 120, w: 200, h: 120 },
        },
      },
    }, { descDir: dir });
    assert.equal(validIssues.filter(item => item.level === 'error').length, 0);
    assert.equal(validIssues.some(item => item.code === 'LAYOUT_KEY_DANGLING'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[业务] canvas.elements 校验 ID 唯一性、图片路径越界与必填字段', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'miyoo-schema-el-err-'));
  try {
    const dupIssues = await validate({
      canvas: {
        schema: 'miyoo/0',
        scenes: [{ id: 'home', source: { kind: 'placeholder' } }],
        elements: [{ id: 'home', kind: 'text', text: 'dup' }],
      },
    }, { descDir: dir });
    assert.ok(dupIssues.some(item => item.code === 'ID_DUPLICATE'));

    const escapeIssues = await validate({
      canvas: {
        schema: 'miyoo/0',
        scenes: [],
        elements: [{ id: 'img-bad', kind: 'image', src: '../secret.png' }],
      },
    }, { descDir: dir });
    assert.ok(escapeIssues.some(item => item.code === 'PATH_ESCAPES_BASE'));

    const missingSrcIssues = await validate({
      canvas: {
        schema: 'miyoo/0',
        scenes: [],
        elements: [{ id: 'img-nosrc', kind: 'image' }],
      },
    }, { descDir: dir });
    assert.ok(missingSrcIssues.some(item => item.code === 'STRUCTURE_INVALID'));

    const invalidCases = [
      {
        label: 'fontSize 越界',
        doc: { canvas: { schema: 'miyoo/0', scenes: [], elements: [{ id: 'el-f1', kind: 'text', text: 'a', fontSize: 4 }] } },
      },
      {
        label: 'naturalWidth 负数',
        doc: { canvas: { schema: 'miyoo/0', scenes: [], elements: [{ id: 'el-nw', kind: 'image', src: 'assets/a.png', naturalWidth: -1 }] } },
      },
      {
        label: '未知 kind',
        doc: { canvas: { schema: 'miyoo/0', scenes: [], elements: [{ id: 'el-k', kind: 'shape' }] } },
      },
      {
        label: '文本超 20000 字',
        doc: { canvas: { schema: 'miyoo/0', scenes: [], elements: [{ id: 'el-long', kind: 'text', text: 'x'.repeat(20001) }] } },
      },
      {
        label: 'layout 节点 w/h 为 0 或负数',
        doc: {
          canvas: { schema: 'miyoo/0', scenes: [], elements: [{ id: 'el-ok', kind: 'text', text: 'ok' }] },
          layout: { schema: 'miyoo/0', nodes: { 'el-ok': { x: 0, y: 0, w: 0, h: -5 } } },
        },
      },
    ];
    for (const { label, doc } of invalidCases) {
      const issues = await validate(doc, { descDir: dir });
      assert.ok(issues.some(item => item.level === 'error'), `应拦截：${label}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
