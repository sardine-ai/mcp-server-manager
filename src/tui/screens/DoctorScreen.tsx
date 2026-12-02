/**
 * DoctorScreen - System health check (ink component)
 */

import React, { useState, useEffect } from "react";
import { Box, Text, useInput } from "ink";
import Spinner from "ink-spinner";
import { ScreenLayout } from "../components/index.js";
import { runHealthChecks } from "../../services/doctor.service.js";
import { useTheme } from "../theme/index.js";

interface DoctorScreenProps {
  onBack: () => void;
}

export function DoctorScreen({ onBack }: DoctorScreenProps): React.ReactElement {
  const { theme } = useTheme();
  const [report, setReport] = useState<ReturnType<typeof runHealthChecks> | null>(null);

  useEffect(() => {
    setReport(runHealthChecks());
  }, []);

  // Handle keyboard input
  useInput(() => {
    if (report) {
      onBack();
    }
  });

  if (!report) {
    return (
      <ScreenLayout
        title="System Health Check"
        shortcuts={[{ key: "Any", label: "Go back" }]}
      >
        <Box paddingY={1} gap={1}>
          <Text color={theme.colors.info}>
            <Spinner type="dots" />
          </Text>
          <Text>Running health checks...</Text>
        </Box>
      </ScreenLayout>
    );
  }

  const { checks, allOk } = report;

  return (
    <ScreenLayout
      title="System Health Check"
      shortcuts={[{ key: "Any", label: "Go back" }]}
      footer={
        allOk ? (
          <Text color={theme.colors.success}>✓ All checks passed!</Text>
        ) : (
          <Text color={theme.colors.warning}>⚠ Some checks failed. See above for details.</Text>
        )
      }
    >
      {checks.map((check) => (
        <Box key={check.name} gap={1} marginBottom={1}>
          <Text color={check.status ? theme.colors.success : theme.colors.warning}>{check.status ? "✓" : "✗"}</Text>
          <Text>{check.name}:</Text>
          <Text color={check.status ? theme.colors.success : theme.colors.warning}>{check.info}</Text>
        </Box>
      ))}
    </ScreenLayout>
  );
}

export default DoctorScreen;
