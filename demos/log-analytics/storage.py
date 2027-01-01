"""Persistence layer. Dominated by I/O, so RUSTEEZ should recommend keeping it."""
import json
import sqlite3


def save_report(db_path: str, rows: dict[str, tuple[int, float, float]]) -> None:
    con = sqlite3.connect(db_path)
    con.execute("CREATE TABLE IF NOT EXISTS report (path TEXT, stats TEXT)")
    for path, stats in rows.items():
        con.execute("INSERT INTO report VALUES (?, ?)", (path, json.dumps(stats)))
    con.commit()
    con.close()
