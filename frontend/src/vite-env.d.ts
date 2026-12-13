/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_BLOCKFROST_URL: string;
  readonly VITE_BLOCKFROST_PROJECT_ID: string;
  readonly VITE_INDEXER_URL: string;
  readonly VITE_YACI_ADMIN_URL: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
