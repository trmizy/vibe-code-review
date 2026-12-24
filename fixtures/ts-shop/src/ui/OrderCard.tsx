import { memo, useCallback } from 'react';

export const OrderCard = memo(({ id }: { id: string }) => {
  const onClick = useCallback(() => console.log(id), [id]);
  return <button onClick={onClick}>{id}</button>;
});

export default function OrderList({ ids }: { ids: string[] }) {
  return (
    <ul>
      {ids.map((id) => (
        <OrderCard key={id} id={id} />
      ))}
    </ul>
  );
}
