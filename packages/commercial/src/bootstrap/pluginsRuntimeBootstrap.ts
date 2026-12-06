/**
 * Managed browser plugin workers & PluginRuntimeFacade assembly.
 */
import Docker from "dockerode";
import type IORedis from "ioredis";
import type { LocalCasArtifactBlobStore } from "../agent-sandbox/artifactBlobStore.js";
import type { UserMediaLocation } from "../agent-sandbox/index.js";
import type { CommercialConfig } from "../config.js";
import { rootLogger } from "../logging/logger.js";
import {
  BILI_ACCOUNT_BROKER_ROOT,
  BILI_ACCOUNT_WORKER_ROOT,
  BiliAccountDockerService,
  createBiliAccountRuntimeRegistries,
} from "../plugins/biliAccount.js";
import { BiliAccountSetupManager } from "../plugins/biliAccountSetup.js";
import { ManagedBrowserRuntime } from "../plugins/browserRuntime.js";
import {
  DOUYIN_BROKER_ROOT,
  DOUYIN_WORKER_ROOT,
  DouyinDockerService,
  createDouyinRuntimeRegistries,
} from "../plugins/douyin.js";
import { DouyinSetupManager } from "../plugins/douyinSetup.js";
import { PREFS_PLUGIN_ENABLEMENT } from "../plugins/enablement.js";
import {
  KnowledgePlanetDockerService,
  createKnowledgePlanetRuntimeRegistries,
} from "../plugins/knowledgePlanet.js";
import { KnowledgePlanetAutomationService } from "../plugins/knowledgePlanetAutomation.js";
import { KnowledgePlanetSetupManager } from "../plugins/knowledgePlanetSetup.js";
import { createCommercialLiteratureRuntime } from "../plugins/literatureDb/jieyouLoginSession.js";
import { PluginRuntimeFacade } from "../plugins/runtime.js";
import { WeiboDockerService, createWeiboRuntimeRegistries } from "../plugins/weibo.js";
import { WeiboSetupManager } from "../plugins/weiboSetup.js";
import { ZhihuDockerService, createZhihuRuntimeRegistries } from "../plugins/zhihu.js";
import { ZhihuSetupManager } from "../plugins/zhihuSetup.js";
import {
  createCasAwareRemoteMediaPuller,
  getActiveMasterArtifactBlobStore,
} from "./casMediaRuntimeBootstrap.js";

export function bootstrapPluginsRuntime(deps: {
  cfg: CommercialConfig;
  runtimeChannel: string;
  redis: IORedis;
  artifactBlobStore?: LocalCasArtifactBlobStore;
  knowledgePlanetMediaResolverRef: {
    current: ((userId: string) => Promise<UserMediaLocation>) | undefined;
  };
}) {
  const knowledgePlanetMediaDeps = {
    resolveUserMediaDirs: async (userId: string): Promise<UserMediaLocation> => {
      if (!deps.knowledgePlanetMediaResolverRef.current)
        throw new Error("Knowledge Planet media resolver unavailable");
      return deps.knowledgePlanetMediaResolverRef.current(userId);
    },
    pullRemoteHostMedia: createCasAwareRemoteMediaPuller(
      () => deps.artifactBlobStore ?? getActiveMasterArtifactBlobStore(),
    ),
    stagingRoot: "/var/lib/openclaude-v5/plugin-media-staging",
    expectedOwnerUid: 0,
  };

  let knowledgePlanetService: KnowledgePlanetDockerService | undefined;
  let knowledgePlanetSetup: KnowledgePlanetSetupManager | undefined;
  let weiboService: WeiboDockerService | undefined;
  let weiboSetup: WeiboSetupManager | undefined;
  let zhihuService: ZhihuDockerService | undefined;
  let zhihuSetup: ZhihuSetupManager | undefined;
  let biliAccountService: BiliAccountDockerService | undefined;
  let biliAccountSetup: BiliAccountSetupManager | undefined;
  let douyinService: DouyinDockerService | undefined;
  let douyinSetup: DouyinSetupManager | undefined;
  let knowledgePlanetAutomation: KnowledgePlanetAutomationService | undefined;
  const {
    literatureSetup,
    literatureArtifacts,
    literatureHttp,
    literatureRelogin,
    literatureObserver,
  } = createCommercialLiteratureRuntime({
    runtimeChannel: deps.runtimeChannel,
    redis: deps.redis,
    logger: rootLogger,
  });

  let pluginFacade: PluginRuntimeFacade;
  if (deps.runtimeChannel === "v5" && deps.cfg.OC_RUNTIME_IMAGE_ID) {
    const pluginDocker = deps.cfg.AGENT_DOCKER_SOCKET
      ? new Docker({ socketPath: deps.cfg.AGENT_DOCKER_SOCKET })
      : new Docker();
    knowledgePlanetService = new KnowledgePlanetDockerService(pluginDocker, {
      imageId: deps.cfg.OC_RUNTIME_IMAGE_ID,
      workerRoot: "/var/lib/openclaude-v5/plugin-workers",
      brokerRoot: "/run/openclaude-v5/plugin-browser-brokers",
      expectedOwnerUid: 0,
      socketUid: 1000,
      socketGid: 1000,
    });
    weiboService = new WeiboDockerService(pluginDocker, {
      imageId: deps.cfg.OC_RUNTIME_IMAGE_ID,
      workerRoot: "/var/lib/openclaude-v5/plugin-workers-weibo",
      brokerRoot: "/run/openclaude-v5/plugin-browser-brokers-weibo",
      expectedOwnerUid: 0,
      socketUid: 1000,
      socketGid: 1000,
    });
    zhihuService = new ZhihuDockerService(pluginDocker, {
      imageId: deps.cfg.OC_RUNTIME_IMAGE_ID,
      workerRoot: "/var/lib/openclaude-v5/plugin-workers-zhihu",
      brokerRoot: "/run/openclaude-v5/plugin-browser-brokers-zhihu",
      expectedOwnerUid: 0,
      socketUid: 1000,
      socketGid: 1000,
    });
    biliAccountService = new BiliAccountDockerService(pluginDocker, {
      imageId: deps.cfg.OC_RUNTIME_IMAGE_ID,
      workerRoot: BILI_ACCOUNT_WORKER_ROOT,
      brokerRoot: BILI_ACCOUNT_BROKER_ROOT,
      expectedOwnerUid: 0,
      socketUid: 1000,
      socketGid: 1000,
    });
    douyinService = new DouyinDockerService(pluginDocker, {
      imageId: deps.cfg.OC_RUNTIME_IMAGE_ID,
      workerRoot: DOUYIN_WORKER_ROOT,
      brokerRoot: DOUYIN_BROKER_ROOT,
      expectedOwnerUid: 0,
      socketUid: 1000,
      socketGid: 1000,
    });
    const knowledgePlanetRegistries = createKnowledgePlanetRuntimeRegistries(knowledgePlanetService);
    const weiboRegistries = createWeiboRuntimeRegistries(weiboService);
    const zhihuRegistries = createZhihuRuntimeRegistries(zhihuService);
    const biliAccountRegistries = createBiliAccountRuntimeRegistries(biliAccountService);
    const douyinRegistries = createDouyinRuntimeRegistries(douyinService);
    const browserRuntime = new ManagedBrowserRuntime({
      drivers: new Map([
        ...knowledgePlanetRegistries.drivers,
        ...weiboRegistries.drivers,
        ...zhihuRegistries.drivers,
        ...biliAccountRegistries.drivers,
        ...douyinRegistries.drivers,
      ]),
      launchers: new Map([
        ...knowledgePlanetRegistries.launchers,
        ...weiboRegistries.launchers,
        ...zhihuRegistries.launchers,
        ...biliAccountRegistries.launchers,
        ...douyinRegistries.launchers,
      ]),
      profileRoot: "/var/lib/openclaude-v5/plugin-browser-profiles",
      expectedOwnerUid: 0,
    });
    pluginFacade = new PluginRuntimeFacade({
      redis: deps.redis,
      browserRuntime,
      knowledgePlanetMedia: knowledgePlanetMediaDeps,
      literatureHttp,
      literatureRelogin,
      literatureObserver,
      pluginEnablement: PREFS_PLUGIN_ENABLEMENT,
    });
    knowledgePlanetSetup = new KnowledgePlanetSetupManager(knowledgePlanetService, {
      isAgentReady: (contract) => browserRuntime.supportsContract(contract),
    });
    weiboSetup = new WeiboSetupManager(weiboService, {
      redis: deps.redis,
      isAgentReady: (contract) => browserRuntime.supportsContract(contract),
    });
    zhihuSetup = new ZhihuSetupManager(zhihuService, {
      redis: deps.redis,
      isAgentReady: (contract) => browserRuntime.supportsContract(contract),
    });
    biliAccountSetup = new BiliAccountSetupManager(biliAccountService, {
      redis: deps.redis,
      isAgentReady: (contract) => browserRuntime.supportsContract(contract),
    });
    douyinSetup = new DouyinSetupManager(douyinService, {
      redis: deps.redis,
      isAgentReady: (contract) => browserRuntime.supportsContract(contract),
    });
    knowledgePlanetAutomation = new KnowledgePlanetAutomationService(pluginFacade);
  } else {
    pluginFacade = new PluginRuntimeFacade({
      redis: deps.redis,
      literatureHttp,
      literatureRelogin,
      literatureObserver,
      pluginEnablement: PREFS_PLUGIN_ENABLEMENT,
    });
  }

  return {
    pluginFacade,
    knowledgePlanetSetup,
    weiboSetup,
    zhihuSetup,
    biliAccountSetup,
    douyinSetup,
    knowledgePlanetAutomation,
    literatureSetup,
    literatureArtifacts,
  };
}
