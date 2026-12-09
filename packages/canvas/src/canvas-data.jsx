import { useCallback, useEffect, useRef, useState } from 'react';
import { useAgentPresence } from './agent-presence';

const documents = ['canvas', 'layout', 'annotations'];
const sameEtags = (a, b) => a && b && documents.every(name => a[name] === b[name]);

export function useCanvasData() {
  const { agents, receivePresence, resetPresence } = useAgentPresence();
  const [state, setState] = useState({});
  const [connected, setConnected] = useState(false);
  const current = useRef(null);
  const failed = useRef(false);
  const sequence = useRef(0);

  const refresh = useCallback(async signal => {
    const revision = ++sequence.current;
    try {
      const response = await fetch('/api/canvas', { signal });
      const data = await response.json();
      if (!response.ok) throw new Error(data.diagnostics?.find(item => item.level === 'error')?.message ?? 'HTTP ' + response.status);
      if (sequence.current !== revision) return;
      if (!sameEtags(current.current?.etags, data.etags) || current.current?.scope !== data.scope) current.current = data;
      failed.current = false;
      setState(old => old.data === current.current && !old.error ? old : { data: current.current });
    } catch (error) {
      if (error.name !== 'AbortError' && sequence.current === revision) {
        failed.current = true;
        setState({ data: current.current, error: error.message });
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const events = new EventSource('/api/events');
    events.addEventListener('presence', receivePresence);
    events.onopen = () => {
      setConnected(true);
      void refresh(controller.signal);
    };
    events.onerror = () => {
      setConnected(false);
      resetPresence();
    };
    events.onmessage = event => {
      if (failed.current || !sameEtags(current.current?.etags, JSON.parse(event.data))) void refresh(controller.signal);
    };
    void refresh(controller.signal);
    return () => {
      controller.abort();
      events.close();
    };
  }, [refresh, receivePresence, resetPresence]);

  async function patchDocument(name, body, etag) {
    const response = await fetch('/api/' + name, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"' + (etag ?? 'missing') + '"' },
      body: JSON.stringify(body),
    });
    const result = await response.json().catch(() => ({}));
    if (response.ok || response.status === 409) await refresh();
    return { ...result, ok: response.ok, status: response.status };
  }

  return { ...state, connected, agents, patchDocument };
}

export function writeMessage(result) {
  if (result.status === 428) return '文件版本校验失败。请重新加载画板后再试。';
  if (result.status === 409) return '文件已变化。请核对最新内容，再重新开始编辑。';
  return result.diagnostics?.find(item => item.level === 'error')?.message ?? '写入失败（HTTP ' + result.status + '）';
}
