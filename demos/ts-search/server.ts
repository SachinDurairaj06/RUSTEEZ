import express from "express";
import { fuzzySearch, termFrequencies } from "./search.ts";

const app = express();
let vocabulary: string[] = [];

app.post("/documents", (req, res) => {
  vocabulary = Object.keys(termFrequencies(req.body.documents));
  res.json({ words: vocabulary.length });
});

app.get("/search", (req, res) => {
  res.json(fuzzySearch(vocabulary, String(req.query.q), 2));
});

export function start(port: number) {
  return app.listen(port);
}
