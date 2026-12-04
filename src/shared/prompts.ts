/**
 * Shared prompts for CLI and TUI
 */

import { createInterface } from "node:readline/promises";
import { colors, c, hideCursor, showCursor } from "./colors.js";

export async function confirmAction(message: string, yes: boolean) {
  if (yes) return true;
  if (!process.stdin.isTTY) {
    console.log(`${c.cross} Confirmation required in non-interactive mode`);
    console.log(`${colors.gray}Please run with --yes or -y to confirm${colors.reset}`);
    process.exit(1);
  }

  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await prompt.question(`${message} (y/N) `)).trim().toLowerCase();
    if (answer === "y" || answer === "yes") return true;
    console.log(`${colors.gray}Cancelled${colors.reset}`);
    return false;
  } finally {
    prompt.close();
  }
}

/** Option for select prompts */
export interface SelectOption<T = string> {
  label: string;
  value: T;
  description?: string;
}

/** Prompt for single selection */
export async function promptSelect<T = string>(
  message: string,
  options: SelectOption<T>[]
): Promise<T | null> {
  let selectedIndex = 0;

  function render(): void {
    // Move cursor up to rewrite
    if (selectedIndex > 0 || options.length > 1) {
      process.stdout.write(`\x1b[${options.length + 2}A`);
    }

    console.log(`\n${colors.yellow}?${colors.reset} ${message}`);

    options.forEach((option, index) => {
      const isSelected = index === selectedIndex;
      const prefix = isSelected
        ? `${colors.cyan}❯${colors.reset}`
        : `${colors.gray} ${colors.reset}`;
      const label = isSelected ? `${colors.cyan}${option.label}${colors.reset}` : option.label;
      const desc = option.description
        ? ` ${colors.gray}- ${option.description}${colors.reset}`
        : "";

      console.log(`  ${prefix} ${label}${desc}`);
    });
  }

  return new Promise((resolve) => {
    hideCursor();
    render();

    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");

    const onData = (key: string): void => {
      if (key === "\u001B[A") {
        // Up arrow
        selectedIndex = (selectedIndex - 1 + options.length) % options.length;
        render();
      } else if (key === "\u001B[B") {
        // Down arrow
        selectedIndex = (selectedIndex + 1) % options.length;
        render();
      } else if (key === "\r" || key === "\n") {
        // Enter
        process.stdin.removeListener("data", onData);
        process.stdin.setRawMode(false);
        process.stdin.pause();
        showCursor();
        console.log(`${colors.cyan}Selected: ${options[selectedIndex].label}${colors.reset}`);
        resolve(options[selectedIndex].value);
      } else if (key === "\u0003" || key === "q") {
        // Ctrl+C or q
        process.stdin.removeListener("data", onData);
        process.stdin.setRawMode(false);
        process.stdin.pause();
        showCursor();
        console.log(`${colors.yellow}Cancelled${colors.reset}`);
        resolve(null);
      }
    };

    process.stdin.on("data", onData);
  });
}
