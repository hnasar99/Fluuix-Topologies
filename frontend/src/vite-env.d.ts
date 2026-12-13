/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_INDEXER_URL: string;
  readonly VITE_YACI_ADMIN_URL: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
