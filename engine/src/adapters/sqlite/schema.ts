// The shape of the index as Kysely sees it. Kept in step with the migrations by hand.
import type { Generated } from "kysely";

export interface FoldersTable {
  account_id: string;
  path: string;
  uid_validity: string;
  uid_next: number;
  highest_modseq: string | null;
  indexed_at: number;
}

export interface MessagesTable {
  id: Generated<number>;
  // --- expensive tier: fetched over IMAP, migrate in place ---
  account_id: string;
  folder: string;
  uid_validity: string;
  uid: number;
  message_id: string | null;
  gm_msgid: string | null;
  from_address: string | null;
  from_name: string | null;
  subject: string | null;
  date: number | null;
  internal_date: number | null;
  size: number;
  flags: string;
  list_id: string | null;
  list_unsubscribe: string | null;
  list_unsubscribe_post: string | null;
  authentication_results: string | null;
  // --- cheap tier: derived locally, can be recomputed from the columns above ---
  identity: string;
  from_domain: string | null;
  subject_norm: string | null;
  list_key: string | null;
  seen: number;
  flagged: number;
  unsub_one_click: number;
  unsub_web: number;
  unsub_mailto: number;
  dkim_aligned: number;
  /** 1 on exactly one row per identity: the copy that bundles count. */
  is_primary: Generated<number>;
}

export interface Database {
  folders: FoldersTable;
  messages: MessagesTable;
}
