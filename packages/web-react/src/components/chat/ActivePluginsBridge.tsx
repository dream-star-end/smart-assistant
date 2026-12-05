import { useEffect } from "react";
import {
  type ActivePluginSummary,
  type ActivePluginsAuthInput,
  useActivePluginsList,
} from "../../hooks/useActivePluginsList";

export default function ActivePluginsBridge(props: {
  enabled: boolean;
  auth: ActivePluginsAuthInput;
  onChange: (plugins: ActivePluginSummary[]) => void;
}) {
  const { plugins } = useActivePluginsList(props.enabled, props.auth);
  const { onChange } = props;
  useEffect(() => {
    onChange(plugins);
  }, [onChange, plugins]);
  return null;
}
