export function vetDsn(raw: string | undefined):
  | { error: string }
  | { host: string; port: number; user: string; password: string; database: string };
