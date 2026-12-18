import React from 'react';
import { Tab, TabList } from '@astryxdesign/core/TabList';
import {
  Badge,
  Divider,
  Heading,
  KeyValueRow,
  Link,
  Price,
  ProductLine,
  ShopButton,
  ShopCard,
  ShopRadioGroup,
  ShopShell,
  Text,
} from './components.jsx';

const ORDER_TABS = [
  { value: 'all', label: '全部' },
  { value: 'unpaid', label: '待付款' },
  { value: 'unshipped', label: '待发货' },
  { value: 'shipping', label: '待收货' },
  { value: 'done', label: '已完成' },
];

const ORDER_LIST = [
  {
    time: '2026-12-13 10:20',
    status: '待付款',
    statusVariant: 'warning',
    image: 'images/coffee-gift-box.jpg',
    alt: '精装咖啡礼盒',
    name: '精装咖啡礼盒等 2 件',
    qty: '共 2 件',
    price: '168.00',
    secondary: { label: '取消订单', href: '/cancel.html' },
    primary: { label: '去支付', href: '/pay.html' },
  },
  {
    time: '2026-12-13 10:20',
    status: '待收货',
    statusVariant: 'info',
    image: 'images/pour-over-kettle.jpg',
    alt: '手冲壶套装',
    name: '手冲壶套装等 2 件',
    qty: '共 2 件',
    price: '256.00',
    secondary: { label: '查看物流', href: '/tracking.html' },
    primary: { label: '确认收货', href: '/order-detail.html' },
  },
  {
    time: '2026-12-13 10:20',
    status: '已完成',
    statusVariant: 'neutral',
    image: 'images/thermos-bottle.jpg',
    alt: '保温杯',
    name: '保温杯 480ml',
    qty: '共 2 件',
    price: '89.00',
    secondary: { label: '电子发票', href: '/invoice.html' },
    primary: { label: '再次购买', href: '/product.html' },
  },
];

export function OrdersPage() {
  return (
    <ShopShell title="我的订单" narrow>
      <TabList value="all" onChange={() => {}} hasDivider size="sm">
        {ORDER_TABS.map(tab => (
          <Tab key={tab.value} value={tab.value} label={tab.label} href="/orders.html" />
        ))}
      </TabList>
      {ORDER_LIST.map(order => (
        <ShopCard key={order.name}>
          <div className="row between">
            <Text color="secondary" size="sm">{order.time}</Text>
            <Badge label={order.status} variant={order.statusVariant} />
          </div>
          <ProductLine
            href="/order-detail.html"
            image={order.image}
            alt={order.alt}
            name={order.name}
            spec={order.qty}
            trailing={<Price value={order.price} />}
          />
          <div className="row end">
            <ShopButton label={order.secondary.label} variant="secondary" size="sm" href={order.secondary.href} />
            <ShopButton label={order.primary.label} variant="primary" size="sm" href={order.primary.href} />
          </div>
        </ShopCard>
      ))}
    </ShopShell>
  );
}

export function CancelPage() {
  return (
    <ShopShell
      title="取消订单"
      back
      narrow
      dock={
        <>
          <ShopButton label="再想想" variant="secondary" href="/orders.html" grow />
          <ShopButton label="确认取消" variant="destructive" href="/orders.html" grow />
        </>
      }
    >
      <ShopCard title="取消原因">
        <ShopRadioGroup
          name="why"
          value="r1"
          options={[
            { value: 'r1', label: '不想要了' },
            { value: 'r2', label: '信息填写错误，重新下单' },
            { value: 'r3', label: '商品价格变化' },
            { value: 'r4', label: '其他原因' },
          ]}
        />
      </ShopCard>
      <ShopCard>
        <ProductLine
          image="images/coffee-gift-box.jpg"
          alt="精装咖啡礼盒"
          name="精装咖啡礼盒"
          spec="深烘 · 8 袋装"
          price="128.00"
          trailing={<Text color="secondary" size="sm">× 1</Text>}
        />
      </ShopCard>
    </ShopShell>
  );
}

export function OrderDetailPage() {
  return (
    <ShopShell
      title="订单详情"
      back
      narrow
      dock={
        <>
          <ShopButton label="电子发票" variant="secondary" href="/invoice.html" grow />
          <ShopButton label="再次购买" variant="primary" grow data-testid="anchor-cta" />
        </>
      }
    >
      <ShopCard>
        <div className="row between">
          <Heading level={2} size="base" weight="bold">待收货</Heading>
          <Badge label="快递到家" variant="info" />
        </div>
        <Link href="/tracking.html" weight="semibold">查看物流详情</Link>
      </ShopCard>
      <ShopCard>
        <div className="row between">
          <Text weight="bold">林小满</Text>
          <Text color="secondary" size="sm">138****5678</Text>
        </div>
        <Text>上海市浦东新区世纪大道 100 号 12 楼</Text>
      </ShopCard>
      <ShopCard>
        <ProductLine
          image="images/coffee-gift-box.jpg"
          alt="精装咖啡礼盒"
          name="精装咖啡礼盒"
          spec="深烘 · 8 袋装"
          price="128.00"
          trailing={<Text color="secondary" size="sm">× 1</Text>}
        />
        <Divider />
        <ProductLine
          image="images/ceramic-dripper.jpg"
          alt="手冲陶瓷滤杯"
          name="手冲陶瓷滤杯"
          spec="米白 · 02 号"
          price="40.00"
          trailing={<Text color="secondary" size="sm">× 1</Text>}
        />
      </ShopCard>
      <ShopCard>
        <KeyValueRow label="订单号" value="20261213000168" />
        <KeyValueRow label="下单时间" value="2026-12-13 10:20" />
        <KeyValueRow label="实付金额" value="168.00" isPrice />
      </ShopCard>
      <section className="hotspot">
        <Text weight="bold">优惠券</Text>
        <Text color="secondary" size="sm">满 199 减 20 · 有效期至 12 月 31 日</Text>
      </section>
    </ShopShell>
  );
}

const TIMELINE_EVENTS = [
  { now: true, title: '派送中', desc: '快递员正在派送，请保持电话畅通', time: '12-13 09:12' },
  { title: '已到达上海浦东集散中心', time: '12-13 05:40' },
  { title: '已从杭州转运中心发出', time: '12-12 22:15' },
  { title: '商家已发货', time: '12-12 16:30' },
  { title: '订单已提交', time: '12-12 10:20' },
];

export function TrackingPage() {
  return (
    <ShopShell title="配送进度" back narrow>
      <ShopCard>
        <div className="row between">
          <Text weight="bold">顺丰速运</Text>
          <Text color="secondary" size="sm">SF1234567890</Text>
        </div>
        <Text color="secondary" size="sm">预计今天 18:00 前送达</Text>
      </ShopCard>
      <ShopCard>
        <ul className="timeline">
          {TIMELINE_EVENTS.map(ev => (
            <li key={ev.time} className={ev.now ? 'now' : undefined}>
              <Text weight="bold" display="block">{ev.title}</Text>
              {ev.desc ? <Text color="secondary" size="sm" display="block">{ev.desc}</Text> : null}
              <Text color="secondary" size="sm" display="block">{ev.time}</Text>
            </li>
          ))}
        </ul>
      </ShopCard>
    </ShopShell>
  );
}

export function InvoicePage() {
  return (
    <ShopShell
      title="电子发票"
      back
      narrow
      dock={
        <>
          <ShopButton label="修改抬头" variant="secondary" href="/addresses.html" grow />
          <ShopButton label="下载发票" variant="primary" href="/invoice.html" grow />
        </>
      }
    >
      <section className="invoice">
        <div className="row between">
          <Heading level={2} size="base" weight="bold">增值税电子普通发票</Heading>
          <Badge label="已开具" variant="success" />
        </div>
        <KeyValueRow label="发票抬头" value="演示科技有限公司" mutedLabel />
        <KeyValueRow label="纳税人识别号" value="91310000DEMO00001X" mutedLabel />
        <KeyValueRow label="开票金额" value="168.00" mutedLabel isPrice />
        <KeyValueRow label="开票时间" value="2026-12-13 10:30" mutedLabel />
      </section>
      <ShopCard title="接收邮箱">
        <Text>demo@example.com</Text>
      </ShopCard>
    </ShopShell>
  );
}
