# Vir demo: ask the vault a question
# Regenerate with: vhs demo.tape  (see CONTRIBUTING.md)
#
# Runs against your real vault, so ask about something public. It makes one
# model call and adds one line to ~/.vir/queries.jsonl. The wait for the model
# is cut out of the recording. If the answer scrolls, vhs never sees the end of
# it and times out: raise Height.
Output assets/demo.gif

Set Shell "bash"
Set FontSize 16
Set Width 1000
Set Height 1040
Set Theme "Catppuccin Mocha"
Set TypingSpeed 45ms
Set WaitTimeout 45s

Hide
Type "export PS1='$ ' && clear"
Enter
Sleep 500ms
Show

Type "# ask your past sessions"
Sleep 300ms
Enter
Type 'vir query "what did we learn about npm publish failing?"'
Sleep 400ms
Enter
Sleep 1500ms
Hide
Wait+Screen /searched [0-9]+/
Show
Sleep 14s
