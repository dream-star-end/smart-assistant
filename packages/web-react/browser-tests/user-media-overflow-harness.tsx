import { createRoot } from "react-dom/client";
import { UserCard } from "../src/components/chat/cards";
import { MediaSignProvider, SignedFileCard } from "../src/components/chat/media";
import type { ChatMessage } from "../src/lib/chat/model";

const LONG_GOOGLE_OAUTH =
  "client_secret_987654321098-abcdefghijklmnopqrstuvwxyz1234a6n165r7e9d1e6.apps.googleusercontent.com.json";

const userWithSignedFile: ChatMessage = {
  id: "u-signed",
  role: "user",
  text: "方案a",
  ts: 1,
  _media: [
    {
      kind: "file",
      url: `/home/agent/.openclaude/uploads/${LONG_GOOGLE_OAUTH}`,
      filename: LONG_GOOGLE_OAUTH,
    },
  ],
};

const userWithDirectAndNoneFiles: ChatMessage = {
  id: "u-other",
  role: "user",
  text: "两个长文件名附件",
  ts: 2,
  _media: [
    {
      kind: "file",
      url: "https://example.test/files/very-long-external-attachment-name-without-spaces-0123456789abcdef.pdf",
      filename: "very-long-external-attachment-name-without-spaces-0123456789abcdef.pdf",
    },
    {
      kind: "file",
      filename: "very-long-unlinked-attachment-name-without-spaces-0123456789abcdef.json",
    },
  ],
};

const userWithShortFile: ChatMessage = {
  id: "u-short",
  role: "user",
  text: "短附件",
  ts: 3,
  _media: [
    {
      kind: "file",
      url: "/home/agent/.openclaude/uploads/notes.txt",
      filename: "notes.txt",
    },
  ],
};

createRoot(document.getElementById("root")!).render(
  <MediaSignProvider
    authKey="fixture"
    sign={async (paths) =>
      Object.fromEntries(paths.map((p) => [p, `/api/media?signed=${encodeURIComponent(p)}`]))
    }
  >
    <div className="mx-auto max-w-3xl space-y-4 px-5 py-8" data-testid="viewport-column">
      <div data-testid="case-signed">
        <UserCard msg={userWithSignedFile} />
      </div>
      <div data-testid="case-other">
        <UserCard msg={userWithDirectAndNoneFiles} />
      </div>
      <div data-testid="case-short">
        <UserCard msg={userWithShortFile} />
      </div>
      <div data-testid="case-unsigned-card" className="flex min-w-0 flex-col items-end">
        <MediaSignProvider authKey="unsigned" sign={null}>
          <SignedFileCard
            src={`/home/agent/.openclaude/uploads/${LONG_GOOGLE_OAUTH}`}
            filename={LONG_GOOGLE_OAUTH}
          />
        </MediaSignProvider>
      </div>
    </div>
  </MediaSignProvider>,
);
