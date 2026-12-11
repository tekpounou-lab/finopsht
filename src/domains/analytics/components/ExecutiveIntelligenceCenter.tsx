import React from "react";
import {
  ExecutiveIntelligenceCenter as ExecutiveIntelligenceCenterImpl,
  type ExecutiveIntelligenceCenterProps,
} from "../../../components/executive/ExecutiveIntelligenceCenter";

export type { ExecutiveIntelligenceCenterProps };

export const ExecutiveIntelligenceCenter: React.FC<ExecutiveIntelligenceCenterProps> = (props) => {
  return <ExecutiveIntelligenceCenterImpl {...props} />;
};

export default ExecutiveIntelligenceCenter;
