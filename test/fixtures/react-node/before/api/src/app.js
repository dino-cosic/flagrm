const express = require("express");
const { total } = require("./checkout");

const app = express();
app.use(express.json());
app.post("/total", async (req, res) => res.json({ total: await total(req.body.items) }));

app.listen(3000);
