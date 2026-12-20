### Fixed
- When the work board types a task's start prompt into Claude Code and the Enter is lost while
  Claude is still starting, Ovis now presses Enter once after the prompt has sat unchanged and
  unsent for about 20 seconds. It never submits text that differs from what the board typed.
