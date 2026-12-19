import { useEffect, useState } from "react";
import type { AuthMode } from "./AuthGate";
import { AppTutorialModal } from "./AppViewportRouter";
import { TutorialCenter } from "../appLazyViews";
import { readLocationRoute, replaceSearchParams } from "../hooks/useAppRoute";
import { api } from "../lib/api";
import type { ProductFeatureId } from "../lib/productCapabilities";
import type { TutorialCase, TutorialCaseId } from "../lib/tutorialCaseCatalog";
import type { TutorialTab, TutorialWorkId } from "../lib/tutorialHref";

const EMPTY_WS_MESSAGES: never[] = [];
const EMPTY_SESSIONS: never[] = [];

function clearTutorialQueryParams() {
  const sp = new URLSearchParams(window.location.search);
  let changed = false;
  for (const key of ["panel", "topic", "case", "community", "tab", "work", "step"]) {
    if (sp.has(key)) {
      sp.delete(key);
      changed = true;
    }
  }
  if (changed) replaceSearchParams(sp);
}

export function LandingTutorialOverlay({
  onClose,
  setAuthMode,
  setView,
}: {
  onClose: () => void;
  setAuthMode: React.Dispatch<React.SetStateAction<AuthMode>>;
  setView: React.Dispatch<React.SetStateAction<"home" | "app">>;
}) {
  const initial = readLocationRoute(location);
  const [open, setOpen] = useState(true);
  const [blogEnabled, setBlogEnabled] = useState(false);
  const [sessionGoalsEnabled, setSessionGoalsEnabled] = useState(false);
  const [topic, setTopic] = useState<ProductFeatureId | null>(initial.tutorialTopic);
  const [caseId, setCase] = useState<TutorialCaseId | null>(initial.tutorialCase);
  const [community, setCommunity] = useState<string | null>(initial.tutorialCommunity);
  const [tab, setTab] = useState<TutorialTab | null>(initial.tutorialTab);
  const [work, setWork] = useState<TutorialWorkId | null>(initial.tutorialWork);
  const [step, setStep] = useState<number | null>(initial.tutorialStep);

  useEffect(() => {
    let cancelled = false;
    api
      .getPublicConfig()
      .then((cfg) => {
        if (cancelled) return;
        setBlogEnabled(cfg.featureCommunityBlog === true);
        setSessionGoalsEnabled(cfg.featureSessionGoals === true);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const handleSetOpen: React.Dispatch<React.SetStateAction<boolean>> = (next) => {
    setOpen((prev) => {
      const resolved = typeof next === "function" ? next(prev) : next;
      if (!resolved) {
        clearTutorialQueryParams();
        onClose();
      }
      return resolved;
    });
  };

  const handleRunCase = (item: TutorialCase) => {
    try {
      sessionStorage.setItem(
        "oc_v5_pending_case",
        JSON.stringify({ caseId: item.id, starterPrompt: item.starterPrompt }),
      );
    } catch {
      /* quota / private mode */
    }
    clearTutorialQueryParams();
    setOpen(false);
    onClose();
    setAuthMode("login");
    setView("app");
  };

  return (
    <AppTutorialModal
      TutorialCenter={TutorialCenter}
      mode="landing"
      open={open}
      topic={topic}
      caseId={caseId}
      community={community}
      tab={tab}
      work={work}
      step={step}
      sessionGoalsEnabled={sessionGoalsEnabled}
      blogEnabled={blogEnabled}
      blogRequest={null}
      setOpen={handleSetOpen}
      setTopic={setTopic}
      setCase={setCase}
      setCommunity={setCommunity}
      setTab={setTab}
      setWork={setWork}
      setStep={setStep}
      onRunCase={handleRunCase}
      userId={null}
      auth={null}
      activeId={undefined}
      activeSess={undefined}
      sessions={EMPTY_SESSIONS}
      wsMessages={EMPTY_WS_MESSAGES}
      sending={false}
      setAuthMode={setAuthMode}
      setView={setView}
      tutorialActionContext={{
        authenticated: false,
        featureImage2: false,
        microphone: false,
      }}
      runTutorialAction={() => {
        clearTutorialQueryParams();
        setOpen(false);
        onClose();
        setAuthMode("login");
        setView("app");
      }}
    />
  );
}
