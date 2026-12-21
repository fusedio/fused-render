# Getting oriented in a canvas
trigger: the user asks what a canvas does, how its nodes connect, where some data comes from, or why something on it looks wrong

1. Read `canvas.toml`: the `[[canvas.nodes]]` rows are the nodes, `edges` says what feeds what, and a row of type `udf-folder` groups the nodes in its `childUdfOrder`.
2. Each node has one source file at the root of the folder, named after the node: `.py` is a UDF, `.json` a widget, `.html` an HTML node, `.md` a note.
3. Follow the data, not the layout: start at the node the question is about and walk its incoming edges back to the sources.
4. Say what you read, then what you conclude. When the files do not answer the question, say so and offer to run the node or start a task; do not guess at data you have not looked at.
5. What you remember about this canvas is why things are the way they are. What the files say is how they are now. When the two disagree, the files are right and your memory needs correcting.
