/// <reference types="vite/client" />

import type { AntigravityApi } from '../main/preload';

declare module '*.svg' {
  const src: string;
  export default src;
}



declare global {
  interface Window {
    antigravityApi: AntigravityApi;
  }
}

export {};
