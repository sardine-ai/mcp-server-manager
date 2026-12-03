import { useState } from "react";
import { Text, useInput } from "ink";
import TextInput from "ink-text-input";
import { parseCredentialCommand } from "../../services/credential-command.service.js";
import { REDACTED_PLACEHOLDER } from "../../shared/redaction.js";

const MODES = ["Value", "Command", "None"] as const;

interface CredentialInputProps {
  value: string;
  command?: string[];
  onSubmit: (value: string, command?: string[]) => void;
}

export function CredentialInput({ value, command, onSubmit }: CredentialInputProps) {
  const [selected, setSelected] = useState(command ? 1 : 0);
  const [literal, setLiteral] = useState(value);
  const [argv, setArgv] = useState(command ? REDACTED_PLACEHOLDER : "");
  const [error, setError] = useState<string>();
  const mode = MODES[selected];

  useInput((_input, key) => {
    if (key.upArrow || key.downArrow) {
      setSelected((current) => (current + MODES.length + (key.upArrow ? -1 : 1)) % MODES.length);
      setError(undefined);
    }
    if (key.return && mode === "None") onSubmit("");
  });

  return (
    <>
      <Text>
        Source (↑/↓){" "}
        {MODES.map((item) => (
          <Text key={item} inverse={item === mode}>
            {" "}
            {item}{" "}
          </Text>
        ))}
      </Text>
      {mode === "Value" && (
        <TextInput
          value={literal}
          mask={literal === REDACTED_PLACEHOLDER ? undefined : "*"}
          onChange={setLiteral}
          onSubmit={onSubmit}
        />
      )}
      {mode === "Command" && (
        <>
          <Text dimColor>
            JSON argv, starting with an absolute executable path. Put secret values in the secret
            store.
          </Text>
          <TextInput
            value={argv}
            onChange={setArgv}
            onSubmit={(input) => {
              try {
                onSubmit(
                  "",
                  input === REDACTED_PLACEHOLDER && command
                    ? command
                    : parseCredentialCommand(input)
                );
              } catch (err) {
                setError(err instanceof Error ? err.message : "Invalid credential command");
              }
            }}
          />
        </>
      )}
      {error && <Text color="red">{error}</Text>}
    </>
  );
}
