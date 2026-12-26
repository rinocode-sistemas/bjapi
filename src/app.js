const express = require("express");
const cors = require("cors");

const authRoutes = require("./routes/auth.routes");
const empresasRoutes = require("./routes/empresas.routes");
const usuariosRoutes = require("./routes/usuarios.routes");
const integracaoRoutes = require("./routes/integracao.routes");
const vendedoresRoutes = require("./routes/vendedores.routes");
const formasPagamentoRoutes = require("./routes/formasPagamento.routes");
const gatewaysPagamentoRoutes = require("./routes/gatewaysPagamento.routes");
const lojaConfigRoutes = require("./routes/lojaConfig.routes");
const bairrosRoutes = require("./routes/bairros.routes");
const produtosRoutes = require("./routes/produtos.routes");
const gruposProdutosRoutes = require("./routes/gruposProdutos.routes");
const categoriasOpcionaisGrupoRoutes = require("./routes/categoriasOpcionaisGrupo.routes");
const tabelasDePrecoRoutes = require("./routes/tabelasDePreco.routes");
const localidadesRoutes = require("./routes/localidades.routes");
const onboardingRoutes = require("./routes/onboarding.routes");
const cuponsRoutes = require("./routes/cupons.routes");
const cnpjRoutes = require("./routes/cnpj.routes");
const pedidosRoutes = require("./routes/pedidos.routes");
const contatoRoutes = require("./routes/contato.routes");
const apiTokensRoutes = require("./routes/apiTokens.routes");
const apiExternaRoutes = require("./routes/apiExterna.routes");
const fichaRoutes = require("./routes/ficha.routes");
const etiquetasRoutes = require("./routes/etiquetas.routes");
const pdvRoutes = require("./routes/pdv.routes");
const { errorHandler } = require("./middleware/errorHandler");

const app = express();

// Aberto pra qualquer origem — a autenticação é via Bearer token no header
// (localStorage/sessionStorage no client), nunca cookie, então não existe
// risco de CSRF por credencial ambiente que uma allowlist de origem evitaria.
// Evita ter que manter CORS_ORIGIN sincronizado entre local, Vercel e Plesk.
app.use(cors());
// Limite maior que o padrão (100kb) para caber a logo da loja, enviada como
// data URL base64 no corpo JSON.
app.use(express.json({ limit: "5mb" }));

app.get("/", (_req, res) => {
  res.json({ status: "ok", message: "bjapi rodando" });
});

app.use("/api/auth", authRoutes);
// Antes de empresasRoutes: o router.use(SUPER) de lá não pode engolir
// essa rota (ela já exige SUPER por conta própria, de qualquer forma).
app.use("/api/empresas/:empresaId/tokens", apiTokensRoutes);
app.use("/api/empresas", empresasRoutes);
app.use("/api/usuarios", usuariosRoutes);
app.use("/api/integracao", integracaoRoutes);
app.use("/api/vendedores", vendedoresRoutes);
app.use("/api/formas-pagamento", formasPagamentoRoutes);
app.use("/api/gateways-pagamento", gatewaysPagamentoRoutes);
app.use("/api/loja-config", lojaConfigRoutes);
app.use("/api/bairros", bairrosRoutes);
app.use("/api/produtos", produtosRoutes);
app.use("/api/grupos-produtos", gruposProdutosRoutes);
app.use("/api/grupos-produtos", categoriasOpcionaisGrupoRoutes);
app.use("/api/tabelas-preco", tabelasDePrecoRoutes);
app.use("/api/localidades", localidadesRoutes);
app.use("/api/onboarding", onboardingRoutes);
app.use("/api/cupons", cuponsRoutes);
app.use("/api/cnpj", cnpjRoutes);
app.use("/api/pedidos", pedidosRoutes);
app.use("/api/contato", contatoRoutes);
// Modelos de etiqueta de produto (admin → Produtos → Gerar etiquetas).
app.use("/api/etiquetas-modelos", etiquetasRoutes);
// Ficha técnica, produção e formação de preço (app Beijaflorficha).
app.use("/api/ficha", fichaRoutes);
// PDV Frente de Caixa BF: login com usuário e senha do beijaflor, regras de
// preço, modelos de etiqueta e cobranças do gateway de pagamento.
app.use("/api/pdv", pdvRoutes);
// API externa pra ERPs de terceiros — autenticada por ApiToken (superadmin).
app.use("/api/v1", apiExternaRoutes);

app.use((_req, res) => {
  res.status(404).json({ message: "Rota não encontrada." });
});

app.use(errorHandler);

module.exports = app;
