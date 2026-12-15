import { useRef } from "react";

import { BloxMindLogo } from "@/components/BloxMindLogo";
import Chat from "@/components/Chat";
import ErrorBoundary from "@/components/ErrorBoundary";
import { ThemeProvider } from "@/components/theme-provider";
import { Toaster } from "@/components/ui/sonner";
import { useUpdater } from "@/hooks/useUpdater";
import { ActiveSessionProvider } from "@/providers/ActiveSessionProvider";
import { ExplorerReferenceProvider } from "@/providers/ExplorerReferenceProvider";
import { OpenCodeClientProvider } from "@/providers/OpenCodeClientProvider";
import { PreferencesProvider } from "@/providers/PreferencesProvider";
import { ProjectIndexProvider } from "@/providers/ProjectIndexProvider";
import { QueryProvider } from "@/providers/QueryProvider";
import { StudioTargetProvider } from "@/providers/StudioTargetProvider";

function AppInner() {
  useUpdater();

  return (
    <main className="flex h-full flex-col overflow-hidden">
      <div className="app-titlebar flex h-10 shrink-0 items-center justify-between gap-3 border-b border-border/70 bg-card px-3">
        <div className="flex items-center gap-2" title="BloxMind">
          <BloxMindLogo size={18} />
          <span className="font-serif text-[13px] italic text-foreground">BloxMind</span>
        </div>
        <div />
      </div>
      <ErrorBoundary>
        <Chat />
      </ErrorBoundary>
      <Toaster />
    </main>
  );
}

function App() {
  const activeSessionIdRef = useRef<string | null>(null);

  return (
    <ErrorBoundary>
      <QueryProvider>
        <ThemeProvider>
          <OpenCodeClientProvider activeSessionIdRef={activeSessionIdRef}>
            <ActiveSessionProvider activeSessionIdRef={activeSessionIdRef}>
              <PreferencesProvider>
                <StudioTargetProvider>
                  <ExplorerReferenceProvider>
                    <ProjectIndexProvider>
                      <AppInner />
                    </ProjectIndexProvider>
                  </ExplorerReferenceProvider>
                </StudioTargetProvider>
              </PreferencesProvider>
            </ActiveSessionProvider>
          </OpenCodeClientProvider>
        </ThemeProvider>
      </QueryProvider>
    </ErrorBoundary>
  );
}

export default App;
