// @ts-check
import { createBrowserSttManager } from '../../voice-browser-stt.mjs';
import { createVoiceLocalAsrService } from '../../voice-local-asr.mjs';
import { createLocalPolishManager } from '../../voice-local-polish.mjs';
import { createVoiceSummarizer } from '../../voice-summarize.mjs';
import { defineDomain } from '../service-container.mjs';

export const voiceDomain = defineDomain({
  id: 'voice',
  serverServices: {
    voiceSummarizer: {
      create: ctx => ctx.injectedServices?.voiceSummarizer
        ?? createVoiceSummarizer({
          miyooHomeDir: ctx.capturedMiyooHome,
          ...ctx.options?.voiceSummarizerOptions,
        }),
    },
    browserSttManager: {
      create: ctx => ctx.injectedServices?.browserSttManager
        ?? createBrowserSttManager({
          miyooHomeDir: ctx.capturedMiyooHome,
          ...ctx.options?.browserSttOptions,
        }),
      dispose: mgr => mgr?.cancelDownload?.(),
    },
    localAsrService: {
      create: ctx => (ctx.network?.isPublicReview
        ? null
        : createVoiceLocalAsrService({
            miyooHomeDir: ctx.capturedMiyooHome,
            subprocessSupervisor: ctx.container?.has?.('subprocessSupervisor') ? ctx.get('subprocessSupervisor') : null,
            ...ctx.options?.voiceLocalAsrOptions,
          })),
      dispose: svc => svc?.dispose?.(),
    },
    localPolishManager: {
      create: ctx => (ctx.network?.isPublicReview
        ? null
        : createLocalPolishManager({
            miyooHomeDir: ctx.capturedMiyooHome,
            subprocessSupervisor: ctx.container?.has?.('subprocessSupervisor') ? ctx.get('subprocessSupervisor') : null,
            ...ctx.options?.voiceLocalPolishOptions,
          })),
      dispose: mgr => {
        mgr?.dispose?.();
      },
    },
  },
});
