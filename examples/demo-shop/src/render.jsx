import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  CartPage,
  ConfirmPage,
  HomePage,
  PayPage,
  ProductPage,
  ResultPage,
  ShippingPage,
  SubmittedPage,
} from './pages-flow.jsx';
import {
  CancelPage,
  InvoicePage,
  OrderDetailPage,
  OrdersPage,
  TrackingPage,
} from './pages-orders.jsx';
import {
  AddressesPage,
  EmptyPage,
  LongTextPage,
  PayTimeoutPage,
  StockChangePage,
} from './pages-edge.jsx';

export const PAGES = [
  { id: 'home', title: '演示商城', Component: HomePage },
  { id: 'product', title: '商品详情', Component: ProductPage },
  { id: 'cart', title: '购物车', Component: CartPage },
  { id: 'shipping', title: '配送方式', Component: ShippingPage },
  { id: 'confirm', title: '确认订单', Component: ConfirmPage },
  { id: 'pay', title: '选择支付', Component: PayPage },
  { id: 'submitted', title: '订单提交', Component: SubmittedPage },
  { id: 'result', title: '支付结果', Component: ResultPage },
  { id: 'orders', title: '查看订单', Component: OrdersPage },
  { id: 'cancel', title: '取消订单', Component: CancelPage },
  { id: 'order-detail', title: '订单详情', Component: OrderDetailPage },
  { id: 'tracking', title: '配送进度', Component: TrackingPage },
  { id: 'invoice', title: '电子发票', Component: InvoicePage },
  { id: 'pay-timeout', title: '支付超时', Component: PayTimeoutPage },
  { id: 'stock-change', title: '库存变更', Component: StockChangePage },
  { id: 'addresses', title: '常用地址', Component: AddressesPage },
  { id: 'empty', title: '购物车为空', Component: EmptyPage },
  { id: 'long-text', title: '长文本', Component: LongTextPage },
];

export function renderPageDocument({ title, Component }) {
  const body = renderToStaticMarkup(React.createElement(Component));
  return `<!doctype html>
<html lang="zh-CN" data-astryx-theme="stone">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>${title}</title>
  <link rel="stylesheet" href="/astryx/theme.css">
  <link rel="stylesheet" href="/astryx.css">
  <link rel="stylesheet" href="/shop.css">
  <script src="/shop.js"></script>
</head>
<body>
${body}
</body>
</html>
`;
}
